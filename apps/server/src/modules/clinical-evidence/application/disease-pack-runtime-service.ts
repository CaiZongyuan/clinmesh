import { sameClinicalPromptActionContext, type ClinicalPromptActionContext } from '@clinmesh/contracts/clinical-prompt-context'
import { DemoProfileCapabilityError, isDemoProfileCapabilityDisabled, type DemoProfileId } from '../../../kernel/index.ts'
import type { PatientPackBindingService } from './patient-pack-binding-service.ts'
import type { SubjectPackBinding } from '@clinmesh/contracts/patient-pack-binding'
import type { ClinicalEvidenceDiseasePackRegistryPort, DiseasePackDeclarationContext, DiseasePackDeclarationScope } from '../ports.ts'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { ClinicalFact, ClinicalFactCategory, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import { diseasePackComparisonResultSchema, type DiseasePackComparisonResult } from '@clinmesh/contracts/disease-pack-operators'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import {
  diseasePackRuntimeBundleSchema,
  diseasePackRuntimeEntrySchema,
  diseasePackSlugSchema,
  diseasePackTaskFactsResponseSchema,
  diseasePackTaskReadinessResultSchema,
  diseasePackToggleBodySchema,
  diseasePackToolAuthorizeBodySchema,
  formatOperatorVersionKey,
  isOperatorVersionLockCompatible,
  parsePlatformOperatorResult,
  platformOperatorResultSchema,
  type DeduplicatedQuestionnaireItem,
  type DiseasePack,
  type DiseasePackCatalogList,
  type DiseasePackDegradationState,
  type DiseasePackDegradedOperator,
  type DiseasePackFileChecksum,
  type DiseasePackMatchedCondition,
  type DiseasePackOperatorDeclaration,
  type DiseasePackOperatorFailureReason,
  type DiseasePackRuntimeBundle,
  type DiseasePackRuntimeEntry,
  type DiseasePackStatus,
  type DiseasePackTaskFactsResponse,
  type DiseasePackTaskReadinessResult,
  type DiseasePackToggleBody,
  type DiseasePackTrustLevel,
  type EffectiveDiseasePack,
  type InstalledDiseasePackVersion,
  type OperatorVersionLockRecord,
  type PlatformOperatorInput,
  type PlatformOperatorResult,
} from '@clinmesh/contracts/disease-pack'
import { type PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import { isAtOrBeforeCutoff, isBeforeCutoff, parseIsoTimestampMs } from '@clinmesh/core/as-of-cutoff'
import { formatClinicalFactSummaryZh, resolveCanonicalItemCode } from '@clinmesh/core/clinical-fact-ledger'
import {
  resolveEffectiveConceptVocabulary,
} from '@clinmesh/core/concept-vocabulary'
import {
  DEFAULT_PUBLIC_DISEASE_PACK_LAYER,
  DiseasePackValidationError,
  canonicalizeDiseasePackJson,
  collectDeclaredTaskItemCodes,
  deduplicateQuestionnaireItems,
  evaluatePackActivation,
  evaluatePackExit,
  evaluatePackStages,
  evaluateTaskReadiness,
  filterLedgerForTaskView,
  mergeThreeLayerPack,
  resolveEffectivePackStatus,
  validateAndParseDiseasePack,
  type PackMatchedCondition,
  type PublicLayerPolicyInput,
} from '@clinmesh/core/disease-pack'
import { isReportedRiskInSubjectScope, matchesCoronaryStent } from '@clinmesh/core/clinical-score-input-rules'
import { deriveAcuteMeasurementInputs, deriveAdmissionVitalInputs, derivePlatformClinicalHistory, getPlatformOperator, listPlatformOperators, selectPlatformOperatorFacts, type PlatformOperatorDefinition } from '@clinmesh/core/platform-operators'
import { toFactVersionRefs } from '@clinmesh/core/clinical-prompt-cards'
import {
  AuditQuery,
  canonicalJsonHash,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { ConceptMappingPort } from '../../hospital-catalog/index.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import {
  CONSECUTIVE_OPERATOR_TIMEOUT_DISABLE_THRESHOLD,
  deriveOperatorSubject,
  resolveOperatorParams,
  selectScorableFactsForOperator,
} from '../domain/operator-runtime-rules.ts'
import {
  ClinicalEvidenceRepository,
} from '../infra/clinical-evidence-repository.ts'
import {
  assembleDiseasePackArtifact,
  computeDiseasePackContentHash,
  readDiseasePackArchiveBytes,
  readDiseasePackArchiveFile,
  readDiseasePackDirectory,
  sha256HexBytes,
  type LoadedDiseasePackArtifact,
} from '../infra/disease-pack-artifact-reader.ts'
import { DiseasePackTrustStore, resolveDiseasePackTrust } from '../infra/disease-pack-trust.ts'
import { QuickJsOperatorSandbox } from '../infra/operator-sandbox.ts'
import type {
  ClinicalEvidenceFactLedgerPort,
  DsapInpatientHost,
  DsapOutpatientContext,
  ExecuteDiseasePackOperatorInput,
  InpatientSubjectResolverPort,
  OutpatientSubjectResolverPort,
} from '../ports.ts'
import { mergePersistedHospitalConceptMappings } from './hospital-concept-mapping-merge.ts'

export { DiseasePackRuntimeError }

const fhirEncounterRefResourceSchema = z.object({
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  id: z.string().min(1),
  resourceType: z.string().min(1),
}).loose()

function deriveSyntheticChecksumsForPack(pack: DiseasePack): DiseasePackFileChecksum[] {
  const { manifest: _manifest, ...sections } = pack
  return [{
    path: 'data/pack-inline.json',
    sha256: sha256HexBytes(canonicalizeDiseasePackJson(sections)),
  }]
}

/**
 * 计算与 v1 审批记录 `source_fingerprint` 对齐的规范内容指纹。
 * 仅当 v2 包不携带任何算子（v1 无算子）时，按 v1 清单字段与无 `anchors` 触发器做确定性投影求 SHA-256；
 * 含算子或任意临床内容变化均不会命中历史 v1 指纹。
 */
export function computeLegacyV1DiseasePackFingerprint(pack: DiseasePack): string | null {
  if (
    pack.manifest.operators.length > 0
    || pack.manifest.comparisons !== undefined
    || pack.manifest.applicability !== undefined
    || pack.manifest.relations !== undefined
    || pack.manifest.exclusiveSlots !== undefined
    || pack.preVisitQuestions !== undefined
    || pack.followUpProtocols !== undefined
    || pack.summaryBlocks !== undefined
    || pack.safetyDeclarations !== undefined
  ) {
    return null
  }
  const v1Manifest = {
    dependencies: pack.manifest.dependencies,
    id: pack.manifest.id,
    packType: pack.manifest.packType,
    specialty: pack.manifest.specialty,
    status: pack.manifest.status,
    supportedTasks: pack.manifest.supportedTasks,
    titleEn: pack.manifest.titleEn,
    titleZh: pack.manifest.titleZh,
    version: pack.manifest.version,
  }
  const v1Triggers = pack.triggers.map(({ anchors: _anchors, ...rest }) => rest)
  return canonicalJsonHash({
    ...pack,
    manifest: v1Manifest,
    triggers: v1Triggers,
  })
}

/** 计算内存专病包对象的确定性内容哈希（v2 形态：对 manifest 与规范化文件校验清单求 SHA-256）。 */
export function computeDiseasePackFingerprint(pack: DiseasePack): string {
  return computeDiseasePackContentHash(pack.manifest, deriveSyntheticChecksumsForPack(pack))
}

/**
 * 从当前模块目录向上查找 `@clinmesh/server` 包内资产（兼容 `src/application`、打包后的 `dist/`、`dist/assets/`
 * 以及任意工作目录），避免 `pnpm start` 运行 `dist/index.js` 时相对路径错位。
 */
export function resolveServerPackageAsset(
  relativePath: string,
  moduleDir = import.meta.dirname,
): string {
  let current = resolve(moduleDir)
  for (let depth = 0; depth < 7; depth += 1) {
    const candidate = join(current, relativePath)
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const cwdDirect = resolve(process.cwd(), relativePath)
  if (existsSync(cwdDirect)) return cwdDirect
  const cwdServer = resolve(process.cwd(), 'apps/server', relativePath)
  if (existsSync(cwdServer)) return cwdServer
  return resolve(moduleDir, '../..', relativePath)
}

export function discoverDefaultDiseasePackDirs(moduleDir?: string): string[] {
  const defaultRoot = resolveServerPackageAsset('disease-packs', moduleDir)
  if (!existsSync(defaultRoot)) return []
  return readdirSync(defaultRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => join(defaultRoot, entry.name))
}

const MAX_DERIVED_CACHE_ENTRIES = 512
const packVocabularyCache = new WeakMap<EffectiveDiseasePack, ConceptVocabulary>()
const operatorSourceUtf8Decoder = new TextDecoder('utf-8', { fatal: true })
const isoDateTimeWithOffsetSchema = z.iso.datetime({ offset: true })
const diseasePackToggleReceiptDataSchema = diseasePackRuntimeEntrySchema.extend({
  followUpLdlSummary: z.object({
    atGoal: z.boolean(),
    baselineFactId: z.string().min(1),
    baselineLdlMmolL: z.number().finite().positive(),
    baselineMeasuredAt: isoDateTimeWithOffsetSchema,
    comparisonTextZh: z.string().trim().min(1).max(1000),
    deltaMmolL: z.number().finite(),
    latestFactId: z.string().min(1),
    latestLdlMmolL: z.number().finite().positive(),
    latestMeasuredAt: isoDateTimeWithOffsetSchema,
    targetLdlMmolL: z.number().finite().positive(),
  }).strict().nullable().optional(),
}).transform(({ followUpLdlSummary: _legacySummary, ...entry }) => entry)

export class DiseasePackRegistry {
  readonly #entries = new Map<string, EffectiveDiseasePack>()
  readonly #entriesByVersion = new Map<string, EffectiveDiseasePack>()
  readonly #hospitalOverlays = new Map<string, NonNullable<EffectiveDiseasePack['hospitalOverlay']>>()
  readonly #checksumsByPackKey = new Map<string, readonly DiseasePackFileChecksum[]>()
  readonly #artifactFilesByPackKey = new Map<string, ReadonlyMap<string, Uint8Array>>()
  readonly #derivedCache = new Map<string, unknown>()
  readonly #operatorLockByPackAndOp = new Map<string, OperatorVersionLockRecord>()
  readonly #degradedOperatorsByPackKey = new Map<string, Map<string, DiseasePackDegradedOperator>>()
  readonly #consecutiveTimeouts = new Map<string, number>()
  readonly #publicLayer: PublicLayerPolicyInput
  readonly #registeredClinicianReviewers: readonly ClinicalReviewerRecord[]
  readonly #startupDemotionReasons = new Map<string, readonly string[]>()
  readonly #worldMode: 'sandbox' | 'live'
  readonly #trustStore: DiseasePackTrustStore | undefined
  readonly #builtinArtifacts = new Map<string, LoadedDiseasePackArtifact>()
  readonly #isPersistedBuiltin: ((artifact: LoadedDiseasePackArtifact) => boolean) | undefined
  readonly #assertPersistedIdentityAndLocks: ((candidate: Pick<InstalledDiseasePackVersion, 'packId' | 'packVersion' | 'contentHash' | 'operatorLocks'>) => void) | undefined
  #loadingBuiltin = false
  readonly #changeListeners = new Set<() => void>()

  subscribeToChanges(listener: () => void): () => void {
    this.#changeListeners.add(listener)
    return () => { this.#changeListeners.delete(listener) }
  }

  notifyEnablementChanged(): void {
    this.#derivedCache.clear()
    for (const listener of this.#changeListeners) listener()
  }

  constructor(options?: {
    worldMode?: 'sandbox' | 'live'
    trustStore?: DiseasePackTrustStore | undefined
    isPersistedBuiltin?: ((artifact: LoadedDiseasePackArtifact) => boolean) | undefined
    assertPersistedIdentityAndLocks?: ((candidate: Pick<InstalledDiseasePackVersion, 'packId' | 'packVersion' | 'contentHash' | 'operatorLocks'>) => void) | undefined
    /** 仅用于生产产物校验或显式指定官方内置包发现根目录；普通调用默认从当前服务端模块布局发现。 */
    builtinPacksModuleDir?: string
    publicLayer?: PublicLayerPolicyInput
    includeBuiltinDraftPacks?: boolean
    packs?: readonly unknown[]
    packDirs?: readonly string[]
    overlays?: readonly unknown[]
    registeredClinicianReviewers?: readonly ClinicalReviewerRecord[]
  }) {
    this.#worldMode = options?.worldMode ?? 'sandbox'
    this.#trustStore = options?.trustStore
    this.#isPersistedBuiltin = options?.isPersistedBuiltin
    this.#assertPersistedIdentityAndLocks = options?.assertPersistedIdentityAndLocks
    this.#publicLayer = options?.publicLayer ?? DEFAULT_PUBLIC_DISEASE_PACK_LAYER
    this.#registeredClinicianReviewers = options?.registeredClinicianReviewers ?? []
    const disableDefaultDirs =
      options?.includeBuiltinDraftPacks === false ||
      (options?.packDirs !== undefined && options.packDirs.length === 0)
    if (!disableDefaultDirs) {
      this.#loadingBuiltin = true
      try {
        for (const dir of discoverDefaultDiseasePackDirs(options?.builtinPacksModuleDir)) {
          const loaded = this.loadDirectory(dir)
          this.#builtinArtifacts.set(loaded.contentHash, this.getArtifact(loaded.pack.manifest.id, loaded.pack.manifest.version))
        }
      } finally { this.#loadingBuiltin = false }
    }
    for (const dir of options?.packDirs ?? []) {
      this.loadDirectory(dir)
    }
    for (const rawPack of options?.packs ?? []) {
      this.registerRawPack(rawPack)
    }
    for (const rawOverlay of options?.overlays ?? []) {
      this.applyHospitalOverlay(rawOverlay)
    }
  }

  #versionKey(packId: string, version: string): string {
    return `${packId}@${version}`
  }

  /** 按 `(namespace, packId, version, contentHash)` 统一缓存并淘汰各消费方（CDS/Pharmacy 等）派生结果。 */
  getOrComputeDerived<T>(
    namespace: string,
    effective: EffectiveDiseasePack,
    compute: (effective: EffectiveDiseasePack) => T,
  ): T {
    const key = `${namespace}:${effective.pack.manifest.id}@${effective.pack.manifest.version}:${effective.contentHash}`
    if (this.#derivedCache.has(key)) {
      return this.#derivedCache.get(key) as T
    }
    const built = compute(effective)
    if (this.#derivedCache.size >= MAX_DERIVED_CACHE_ENTRIES) {
      const oldestKey = this.#derivedCache.keys().next().value
      if (oldestKey !== undefined) this.#derivedCache.delete(oldestKey)
    }
    this.#derivedCache.set(key, built)
    return built
  }

  /** 为隔离考卷克隆全部已登记版本，保留制品字节、当前版本选择与运行态投影，不复制算子降级状态。 */
  cloneForEvaluation(): DiseasePackRegistry {
    const cloned = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      packs: [],
      publicLayer: this.#publicLayer,
      registeredClinicianReviewers: this.#registeredClinicianReviewers,
      worldMode: this.#worldMode,
      trustStore: this.#trustStore,
      isPersistedBuiltin: this.#isPersistedBuiltin,
      assertPersistedIdentityAndLocks: this.#assertPersistedIdentityAndLocks,
    })
    for (const [hash, artifact] of this.#builtinArtifacts) cloned.#builtinArtifacts.set(hash, artifact)
    for (const effective of this.#entriesByVersion.values()) {
      const versionKey = this.#versionKey(effective.pack.manifest.id, effective.pack.manifest.version)
      const checksums = this.#checksumsByPackKey.get(versionKey) ?? deriveSyntheticChecksumsForPack(effective.pack)
      const artifactFiles = this.#artifactFilesByPackKey.get(versionKey)
      cloned.#storeEffective(effective, checksums, artifactFiles, false)
      const demotions = this.#startupDemotionReasons.get(versionKey)
      if (demotions !== undefined) {
        cloned.#startupDemotionReasons.set(versionKey, [...demotions])
      }
    }
    for (const [packId, effective] of this.#entries) {
      cloned.#entries.set(packId, effective)
    }
    for (const [packId, overlay] of this.#hospitalOverlays) cloned.#hospitalOverlays.set(packId, overlay)
    for (const [lockKey, lockRecord] of this.#operatorLockByPackAndOp.entries()) {
      cloned.#operatorLockByPackAndOp.set(lockKey, { ...lockRecord })
    }
    return cloned
  }

  #operatorLockKey(packId: string, operatorId: string, operatorVersion: number): string {
    return `${packId}\0${formatOperatorVersionKey(operatorId, operatorVersion)}`
  }

  #operatorTimeoutKey(packId: string, packVersion: string, operatorId: string, operatorVersion: number): string {
    return `${this.#versionKey(packId, packVersion)}\0${formatOperatorVersionKey(operatorId, operatorVersion)}`
  }

  #seedOperatorLocks(pack: DiseasePack, artifactFiles?: ReadonlyMap<string, Uint8Array>): void {
    // 仅使用经过真实制品文件字节摘要校验通过的算子建锁，禁止无制品字节的内存包以声明哈希预占进程锁。
    if (artifactFiles === undefined) return
    const packId = pack.manifest.id
    for (const op of pack.manifest.operators) {
      const lockKey = this.#operatorLockKey(packId, op.id, op.version)
      if (this.#operatorLockByPackAndOp.has(lockKey)) continue
      const bytes = artifactFiles.get(op.entryFile)
      if (bytes === undefined || sha256HexBytes(bytes) !== op.sha256) continue
      this.#operatorLockByPackAndOp.set(lockKey, {
        id: op.id,
        implementationSha256: op.sha256,
        version: op.version,
      })
    }
  }

  assertLoadedIdentityAndLocks(candidate: Pick<InstalledDiseasePackVersion, 'packId' | 'packVersion' | 'contentHash' | 'operatorLocks'>): void {
    const existing = this.#entriesByVersion.get(this.#versionKey(candidate.packId, candidate.packVersion))
    if (existing !== undefined && existing.contentHash !== candidate.contentHash) {
      throw new DiseasePackValidationError('PACK_VERSION_CONTENT_CONFLICT', '同版本内容不可覆盖', 409)
    }
    for (const lock of candidate.operatorLocks) {
      const locked = this.#operatorLockByPackAndOp.get(this.#operatorLockKey(candidate.packId, lock.id, lock.version))
      if (locked !== undefined && !isOperatorVersionLockCompatible(locked, lock)) {
        throw new DiseasePackValidationError('PACK_OPERATOR_VERSION_CONFLICT', `算子 ${lock.id}@${lock.version} 与已加载历史版本的实现冲突`, 409)
      }
    }
  }

  #storeEffective(
    merged: EffectiveDiseasePack,
    checksums: readonly DiseasePackFileChecksum[],
    artifactFiles?: ReadonlyMap<string, Uint8Array>,
    makeCurrent = true,
  ): EffectiveDiseasePack {
    const packId = merged.pack.manifest.id
    const versionKey = this.#versionKey(packId, merged.pack.manifest.version)
    const existing = this.#entriesByVersion.get(versionKey)
    if (existing !== undefined && existing.contentHash !== merged.contentHash) {
      throw new DiseasePackValidationError('PACK_VERSION_CONTENT_CONFLICT', '同版本内容不可覆盖', 409)
    }
    this.#assertPersistedIdentityAndLocks?.({
      packId, packVersion: merged.pack.manifest.version, contentHash: merged.contentHash,
      operatorLocks: merged.pack.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 })),
    })
    if (!makeCurrent && existing !== undefined) return existing
    if (merged.hospitalOverlay !== undefined) {
      this.#hospitalOverlays.set(packId, merged.hospitalOverlay)
      this.#derivedCache.clear()
    }
    if (makeCurrent) this.#entries.set(packId, merged)
    this.#entriesByVersion.set(versionKey, merged)
    this.#checksumsByPackKey.set(versionKey, checksums)
    if (artifactFiles !== undefined) {
      this.#artifactFilesByPackKey.set(versionKey, artifactFiles)
    }
    this.#seedOperatorLocks(merged.pack, artifactFiles)
    return merged
  }

  getArtifact(packId: string, packVersion?: string): LoadedDiseasePackArtifact {
    const effective = this.getEffective(packId, packVersion)
    const files = this.#artifactFilesByPackKey.get(this.#versionKey(packId, effective.pack.manifest.version))
    if (files === undefined) throw new DiseasePackRuntimeError('PACK_EXAM_FAILED', '制品考卷需要已校验的 v2 文件字节', 422)
    return assembleDiseasePackArtifact(files)
  }

  listBuiltinArtifacts(): readonly LoadedDiseasePackArtifact[] {
    return [...this.#builtinArtifacts.values()].map(artifact => assembleDiseasePackArtifact(
      new Map([...artifact.files].map(([path, bytes]) => [path, Uint8Array.from(bytes)])),
    ))
  }

  getOperatorSourceBytes(packId: string, packVersion: string, entryFile: string): Uint8Array | undefined {
    return this.#artifactFilesByPackKey.get(this.#versionKey(packId, packVersion))?.get(entryFile)
  }

  verifyAndRecordOperatorLock(
    packId: string,
    declaration: Pick<DiseasePackOperatorDeclaration, 'id' | 'version'>,
    actualSha256: string,
  ): { readonly ok: true } | { readonly detail: string; readonly ok: false } {
    const lockKey = this.#operatorLockKey(packId, declaration.id, declaration.version)
    const candidate: OperatorVersionLockRecord = {
      id: declaration.id,
      implementationSha256: actualSha256,
      version: declaration.version,
    }
    const existing = this.#operatorLockByPackAndOp.get(lockKey)
    if (existing === undefined) {
      this.#operatorLockByPackAndOp.set(lockKey, candidate)
      return { ok: true }
    }
    if (!isOperatorVersionLockCompatible(existing, candidate)) {
      return {
        detail: `Operator ${declaration.id}@${declaration.version} implementation hash ${actualSha256} conflicts with locked hash ${existing.implementationSha256}`,
        ok: false,
      }
    }
    return { ok: true }
  }

  isOperatorDisabled(packId: string, packVersion: string, operatorId: string, operatorVersion: number): boolean {
    const versionKey = this.#versionKey(packId, packVersion)
    const opKey = formatOperatorVersionKey(operatorId, operatorVersion)
    return this.#degradedOperatorsByPackKey.get(versionKey)?.has(opKey) === true
  }

  recordOperatorSuccess(packId: string, packVersion: string, operatorId: string, operatorVersion: number): void {
    this.#consecutiveTimeouts.delete(
      this.#operatorTimeoutKey(packId, packVersion, operatorId, operatorVersion),
    )
  }

  recordOperatorFailure(
    packId: string,
    packVersion: string,
    operatorId: string,
    operatorVersion: number,
    failure: {
      readonly detail?: string | undefined
      readonly deterministic: boolean
      readonly nowIso: string
      readonly reason: DiseasePackOperatorFailureReason
    },
  ): { readonly disabled: boolean } {
    const versionKey = this.#versionKey(packId, packVersion)
    const opKey = formatOperatorVersionKey(operatorId, operatorVersion)
    const timeoutKey = this.#operatorTimeoutKey(packId, packVersion, operatorId, operatorVersion)

    if (!failure.deterministic && (failure.reason === 'cpu-budget-exceeded' || failure.reason === 'wall-clock-timeout')) {
      const consecutiveCount = (this.#consecutiveTimeouts.get(timeoutKey) ?? 0) + 1
      this.#consecutiveTimeouts.set(timeoutKey, consecutiveCount)
      if (consecutiveCount < CONSECUTIVE_OPERATOR_TIMEOUT_DISABLE_THRESHOLD) {
        return { disabled: false }
      }
    } else {
      this.#consecutiveTimeouts.delete(timeoutKey)
    }

    let degradedByOp = this.#degradedOperatorsByPackKey.get(versionKey)
    if (degradedByOp === undefined) {
      degradedByOp = new Map<string, DiseasePackDegradedOperator>()
      this.#degradedOperatorsByPackKey.set(versionKey, degradedByOp)
    }
    if (!degradedByOp.has(opKey)) {
      const trimmedDetail = failure.detail?.trim().slice(0, 500)
      degradedByOp.set(opKey, {
        degradedAt: failure.nowIso,
        ...(trimmedDetail && trimmedDetail.length > 0 ? { detail: trimmedDetail } : {}),
        operatorId,
        operatorVersion,
        reason: failure.reason,
      })
    }
    return { disabled: true }
  }

  getPackDegradation(packId: string, version?: string): DiseasePackDegradationState | undefined {
    const resolvedVersion = version ?? this.#entries.get(packId)?.pack.manifest.version
    if (resolvedVersion === undefined) return undefined
    const degradedByOp = this.#degradedOperatorsByPackKey.get(this.#versionKey(packId, resolvedVersion))
    if (degradedByOp === undefined || degradedByOp.size === 0) return undefined

    const operators = [...degradedByOp.values()].sort((left, right) => {
      if (left.operatorId !== right.operatorId) {
        return left.operatorId < right.operatorId ? -1 : 1
      }
      return left.operatorVersion - right.operatorVersion
    })
    let earliestDegradedAt = operators[0]!.degradedAt
    for (const op of operators) {
      if (op.degradedAt < earliestDegradedAt) {
        earliestDegradedAt = op.degradedAt
      }
    }
    return {
      degraded: true,
      degradedAt: earliestDegradedAt,
      operators,
    }
  }

  #verifyKnowledgePublicationReviewers(pack: DiseasePack): void {
    const verifiedReviewerIds = new Set(
      this.#registeredClinicianReviewers
        .filter(r => r.licenseVerified === true)
        .map(r => r.reviewerId),
    )
    for (const snapshot of pack.knowledgeSnapshots ?? []) {
      for (const claim of snapshot.claims) {
        if ((claim.status === 'published' || claim.status === 'clinician-reviewed')
          && (claim.reviewerId === null || !verifiedReviewerIds.has(claim.reviewerId))) {
          throw new DiseasePackValidationError(
            'PACK_UNVERIFIED_PUBLICATION',
            `Disease pack ${pack.manifest.id} claim ${claim.id} has status '${claim.status}' with unregistered reviewerId '${claim.reviewerId ?? 'null'}'`,
          )
        }
      }
      for (const topic of snapshot.topics) {
        if ((topic.status === 'published' || topic.status === 'clinician-reviewed')
          && (topic.reviewerId === null || !verifiedReviewerIds.has(topic.reviewerId))) {
          throw new DiseasePackValidationError(
            'PACK_UNVERIFIED_PUBLICATION',
            `Disease pack ${pack.manifest.id} topic ${topic.id} has status '${topic.status}' with unregistered reviewerId '${topic.reviewerId ?? 'null'}'`,
          )
        }
      }
    }
  }

  resolvePackVocabulary(effective: EffectiveDiseasePack): ConceptVocabulary {
    const cached = packVocabularyCache.get(effective)
    if (cached !== undefined) return cached
    const resolved = resolveEffectiveConceptVocabulary({
      ...(effective.hospitalOverlay?.conceptVocabulary === undefined
        ? {}
        : { hospitalLayer: effective.hospitalOverlay.conceptVocabulary }),
      ...(effective.pack.conceptVocabulary === undefined
        ? {}
        : { packLayer: effective.pack.conceptVocabulary }),
    })
    packVocabularyCache.set(effective, resolved)
    return resolved
  }

  registerArtifact(
    snapshot: LoadedDiseasePackArtifact,
    options?: { overlay?: unknown; makeCurrent?: boolean },
  ): EffectiveDiseasePack {
    const artifact = assembleDiseasePackArtifact(snapshot.files)
    const trusted = resolveDiseasePackTrust(artifact, {
      store: this.#trustStore ?? new DiseasePackTrustStore(), worldMode: this.#worldMode,
      builtin: this.#loadingBuiltin || this.#builtinArtifacts.has(artifact.contentHash) || this.#isPersistedBuiltin?.(artifact) === true,
    })
    this.#verifyKnowledgePublicationReviewers(artifact.pack)
    const merged = mergeThreeLayerPack({
      contentHash: artifact.contentHash,
      diseasePack: artifact.pack,
      ...(options?.overlay === undefined ? {} : { hospitalOverlay: options.overlay }),
      publicLayer: this.#publicLayer,
      trustLevel: trusted,
    })
    return this.#storeEffective(merged, artifact.checksums, artifact.files, options?.makeCurrent ?? true)
  }

  registerInstalledArtifact(artifact: LoadedDiseasePackArtifact): EffectiveDiseasePack {
    return this.registerArtifact(artifact, { makeCurrent: false })
  }

  registerRawPack(
    rawPack: unknown,
    options?: {
      checksums?: readonly DiseasePackFileChecksum[]
      contentHash?: string
      overlay?: unknown
      trustLevel?: DiseasePackTrustLevel
    },
  ): EffectiveDiseasePack {
    if (this.#worldMode === 'live') throw new DiseasePackValidationError('PACK_PUBLISHER_UNTRUSTED', 'live 禁止原始包对象注入；须安装已验签制品', 422)
    const parsed = validateAndParseDiseasePack(rawPack)
    this.#verifyKnowledgePublicationReviewers(parsed)
    const checksums = options?.checksums ?? deriveSyntheticChecksumsForPack(parsed)
    const contentHash = options?.contentHash ?? computeDiseasePackContentHash(parsed.manifest, checksums)
    const merged = mergeThreeLayerPack({
      contentHash,
      diseasePack: parsed,
      ...(options?.overlay === undefined ? {} : { hospitalOverlay: options.overlay }),
      publicLayer: this.#publicLayer,
      trustLevel: options?.trustLevel ?? 'dev-unsigned',
    })
    this.#storeEffective(merged, checksums)
    return merged
  }

  loadDirectory(
    dirPath: string,
    options?: { overlay?: unknown; trustLevel?: DiseasePackTrustLevel },
  ): EffectiveDiseasePack {
    const artifact = readDiseasePackDirectory(
      dirPath,
      options?.trustLevel === undefined ? undefined : { trustLevel: options.trustLevel },
    )
    return this.registerArtifact(artifact, options?.overlay === undefined ? undefined : { overlay: options.overlay })
  }

  loadArchiveBytes(
    archiveBytes: Uint8Array,
    options?: { overlay?: unknown; trustLevel?: DiseasePackTrustLevel },
  ): EffectiveDiseasePack {
    const artifact = readDiseasePackArchiveBytes(
      archiveBytes,
      options?.trustLevel === undefined ? undefined : { trustLevel: options.trustLevel },
    )
    return this.registerArtifact(artifact, options?.overlay === undefined ? undefined : { overlay: options.overlay })
  }

  loadArchiveFile(
    archivePath: string,
    options?: { overlay?: unknown; trustLevel?: DiseasePackTrustLevel },
  ): EffectiveDiseasePack {
    const artifact = readDiseasePackArchiveFile(
      archivePath,
      options?.trustLevel === undefined ? undefined : { trustLevel: options.trustLevel },
    )
    return this.registerArtifact(artifact, options?.overlay === undefined ? undefined : { overlay: options.overlay })
  }

  applyHospitalOverlay(rawOverlay: unknown): EffectiveDiseasePack {
    const partial = z.object({ packId: diseasePackSlugSchema }).loose().safeParse(rawOverlay)
    if (!partial.success) {
      throw new DiseasePackValidationError('PACK_SCHEMA_INVALID', 'Hospital overlay must specify a valid packId slug')
    }
    const existing = this.getEffective(partial.data.packId)
    const versionKey = this.#versionKey(existing.pack.manifest.id, existing.pack.manifest.version)
    const checksums = this.#checksumsByPackKey.get(versionKey) ?? deriveSyntheticChecksumsForPack(existing.pack)
    const merged = mergeThreeLayerPack({
      contentHash: existing.contentHash,
      diseasePack: existing.pack,
      ...(existing.effectiveStatus === undefined ? {} : { effectiveStatus: existing.effectiveStatus }),
      hospitalOverlay: rawOverlay,
      publicLayer: this.#publicLayer,
      trustLevel: existing.trustLevel,
    })
    this.#storeEffective(merged, checksums, this.#artifactFilesByPackKey.get(versionKey))
    return merged
  }

  listEffective(): readonly EffectiveDiseasePack[] {
    return [...this.#entries.keys()].sort().map(packId => this.getEffective(packId))
  }

  getEffective(packId: string, version?: string): EffectiveDiseasePack {
    const entry = version === undefined
      ? this.#entries.get(packId)
      : this.#entriesByVersion.get(this.#versionKey(packId, version))
    if (entry === undefined) {
      const label = version === undefined ? packId : `${packId}@${version}`
      throw new DiseasePackRuntimeError('DISEASE_PACK_NOT_FOUND', `未注册专病包 ${label}`, 404)
    }
    const overlay = this.#hospitalOverlays.get(packId)
    const effective = overlay === undefined || entry.hospitalOverlay === overlay ? entry : mergeThreeLayerPack({
      contentHash: entry.contentHash,
      diseasePack: entry.pack,
      ...(entry.effectiveStatus === undefined ? {} : { effectiveStatus: entry.effectiveStatus }),
      hospitalOverlay: overlay,
      publicLayer: this.#publicLayer,
      trustLevel: entry.trustLevel,
    })
    return this.startupDemotionReasons(packId, entry.pack.manifest.version) === undefined
      ? effective : { ...effective, effectiveStatus: 'draft' }
  }

  hasPack(packId: string, version?: string): boolean {
    if (version !== undefined) {
      return this.#entriesByVersion.has(this.#versionKey(packId, version))
    }
    return this.#entries.has(packId)
  }

  activatePack(
    packId: string,
    options?: { packDir?: string; packVersion?: string },
  ): { previousStatus: DiseasePackStatus; effective: EffectiveDiseasePack } {
    if (options?.packDir !== undefined && !this.#entries.has(packId)) {
      const loaded = this.loadDirectory(options.packDir)
      if (loaded.pack.manifest.id !== packId) {
        const wrongKey = this.#versionKey(loaded.pack.manifest.id, loaded.pack.manifest.version)
        this.#entries.delete(loaded.pack.manifest.id)
        this.#entriesByVersion.delete(wrongKey)
        this.#checksumsByPackKey.delete(wrongKey)
        this.#artifactFilesByPackKey.delete(wrongKey)
        throw new DiseasePackRuntimeError(
          'DISEASE_PACK_NOT_FOUND',
          `目录 ${options.packDir} 中的专病包标识为 ${loaded.pack.manifest.id}，与请求的 ${packId} 不一致`,
          404,
        )
      }
    }
    const existing = this.getEffective(packId, options?.packVersion)
    const previousStatus = resolveEffectivePackStatus(existing)
    const overlay = this.#entries.get(packId)?.hospitalOverlay ?? existing.hospitalOverlay
    const versionKey = this.#versionKey(existing.pack.manifest.id, existing.pack.manifest.version)
    const checksums = this.#checksumsByPackKey.get(versionKey) ?? deriveSyntheticChecksumsForPack(existing.pack)
    // 保持制品 manifest、contentHash 与文件集合完全一致，启用态通过独立字段 effectiveStatus 投影。
    const merged = mergeThreeLayerPack({
      contentHash: existing.contentHash,
      diseasePack: existing.pack,
      effectiveStatus: 'active',
      ...(overlay === undefined ? {} : { hospitalOverlay: overlay }),
      publicLayer: this.#publicLayer,
      trustLevel: existing.trustLevel,
    })
    this.#storeEffective(merged, checksums, this.#artifactFilesByPackKey.get(versionKey))
    return { effective: this.getEffective(packId, existing.pack.manifest.version), previousStatus }
  }

  demotePackToDraft(packId: string, reasonsZh: readonly string[], version?: string): EffectiveDiseasePack {
    const existing = this.getEffective(packId, version)
    this.#startupDemotionReasons.set(this.#versionKey(packId, existing.pack.manifest.version), [...reasonsZh])
    this.#derivedCache.clear()
    return { ...existing, effectiveStatus: 'draft' }
  }

  markStartupPackVerified(packId: string, version: string): void {
    if (this.#startupDemotionReasons.delete(this.#versionKey(packId, version))) this.#derivedCache.clear()
  }

  startupDemotionReasons(packId: string, version?: string): readonly string[] | undefined {
    const resolvedVersion = version ?? this.#entries.get(packId)?.pack.manifest.version
    return resolvedVersion === undefined ? undefined : this.#startupDemotionReasons.get(this.#versionKey(packId, resolvedVersion))
  }

  listRegisteredClinicianReviewers(): readonly ClinicalReviewerRecord[] {
    return this.#registeredClinicianReviewers
  }

  listCatalogSummaries(entries = this.listEffective()): DiseasePackCatalogList {
    return {
      items: entries.map((entry) => {
        const degradation = this.getPackDegradation(entry.pack.manifest.id, entry.pack.manifest.version)
        return {
          contentHash: entry.contentHash,
          ...(degradation === undefined ? {} : { degradation }),
          fingerprint: entry.contentHash,
          formatVersion: entry.pack.manifest.formatVersion,
          id: entry.pack.manifest.id,
          packType: entry.pack.manifest.packType,
          publisher: entry.pack.manifest.publisher,
          specialty: entry.pack.manifest.specialty,
          status: resolveEffectivePackStatus(entry),
          supportedTasks: [...entry.pack.manifest.supportedTasks],
          titleEn: entry.pack.manifest.titleEn,
          titleZh: entry.pack.manifest.titleZh,
          trustLevel: entry.trustLevel,
          version: entry.pack.manifest.version,
        }
      }),
    }
  }
}

export interface DiseasePackRuntimeReadPort {
  findLatestAuditIdByOperation(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    operation: string,
  ): string | undefined
  findOutpatientCasePatientId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  findInpatientAdmissionPatientId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): string | undefined
  listPatientInpatientDischarges(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly admission_id: string; readonly event_id: string }>
  listPatientOutpatientEncounters(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly case_id: string; readonly encounter_id: string }>
}

export interface DiseasePackOperatorExecutionFailure {
  readonly reason: DiseasePackOperatorFailureReason | 'input-too-large'
  readonly deterministic: boolean
  readonly detail: string
  readonly durationMs?: number
  readonly cpuTimeMs?: number
  readonly interruptTicks?: number
  readonly cacheHit?: boolean
}

export interface DiseasePackRuntimeServiceOptions {
  demoProfile?: DemoProfileId | undefined
  listEnabledEffectivePacks?: ((context: DiseasePackDeclarationContext, scope: DiseasePackDeclarationScope) => readonly EffectiveDiseasePack[]) | undefined
  resolveDepartmentCode?: ((context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, departmentId: string, wardId?: string) => string | undefined) | undefined
  commands: CommandExecutor
  conceptMappings?: Pick<ConceptMappingPort, 'listConceptMappingsForVocabulary'>
  database: ClinMeshDatabase
  factLedger: Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>
  fhir: FhirRepository
  inpatientSubjectResolver?: InpatientSubjectResolverPort
  now?: (() => Date) | undefined
  operatorSandbox?: QuickJsOperatorSandbox | undefined
  outpatientContext: DsapOutpatientContext
  outpatientSubjectResolver?: OutpatientSubjectResolverPort
  readPort?: DiseasePackRuntimeReadPort
  registry?: DiseasePackRegistry
}

function projectOutpatientSelection(entries: DiseasePackRuntimeEntry[]) {
  const isManagementPack = (entry: DiseasePackRuntimeEntry) => entry.packType !== 'recognition'
  const adopted = entries.filter(entry => entry.bindingStatus === 'adopted' && isManagementPack(entry))
  const eligible = (entry: DiseasePackRuntimeEntry) => entry.status === 'active' && !entry.exited
    && !entry.reviewReason && entry.activationStatus !== 'inapplicable'
  const available = adopted.filter(entry => eligible(entry) && entry.activationStatus === 'active')
  const selected = available.find(entry => entry.manualOverride === 'enabled')
    ?? available.find(entry => entry.bindingSource === 'specialist-visit') ?? available[0]
  for (const entry of entries) {
    const state = entry.bindingStatus === 'adopted' ? 'adopted' : !eligible(entry) ? 'unavailable'
      : entry.bindingStatus === 'disabled' ? 'disabled' : 'candidate'
    const management = isManagementPack(entry)
    entry.outpatientSelection = {
      state, forAdvice: entry === selected,
      actions: state === 'adopted' ? ['disable'] : state === 'unavailable' ? []
        : management && adopted.length ? ['replace'] : state === 'disabled' ? ['enable'] : ['enable', 'ignore'],
    }
  }
}

type RuntimeOverride = { override_mode: 'enabled' | 'disabled' | null; version: number; note: string | null; bindingStatus: SubjectPackBinding['status']; source: SubjectPackBinding['sourceKind']; review: SubjectPackBinding['review'] }

type SubjectBindings = Pick<PatientPackBindingService, 'applySubject' | 'listLocked' | 'listEnrollments' | 'assertHumanDoctor'>

export class DiseasePackRuntimeService {
  #bindings?: SubjectBindings

  attachSubjectBindings(bindings: SubjectBindings) {
    this.#bindings = bindings
  }

  readonly #scopeOptions: Pick<DiseasePackRuntimeServiceOptions, 'listEnabledEffectivePacks' | 'resolveDepartmentCode' | 'demoProfile'>
  readonly registry: DiseasePackRegistry
  readonly #auditQuery: AuditQuery
  readonly #commands: CommandExecutor
  readonly #conceptMappings: Pick<ConceptMappingPort, 'listConceptMappingsForVocabulary'> | undefined
  readonly #evidence: ClinicalEvidenceRepository
  readonly #factLedger: Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>
  readonly #fhir: FhirRepository
  #inpatientSubjectResolver: InpatientSubjectResolverPort | undefined
  readonly #now: () => Date
  readonly #operatorSandbox: QuickJsOperatorSandbox
  readonly #outpatient: DsapOutpatientContext
  #outpatientSubjectResolver: OutpatientSubjectResolverPort | undefined
  readonly #readPort: DiseasePackRuntimeReadPort | undefined

  constructor(options: DiseasePackRuntimeServiceOptions) {
    this.#scopeOptions = options
    this.#auditQuery = new AuditQuery(options.database)
    this.#commands = options.commands
    this.#conceptMappings = options.conceptMappings
    this.#evidence = new ClinicalEvidenceRepository(options.database)
    this.#factLedger = options.factLedger
    this.#fhir = options.fhir
    this.#inpatientSubjectResolver = options.inpatientSubjectResolver
    this.#now = options.now ?? (() => new Date())
    this.#operatorSandbox = options.operatorSandbox ?? new QuickJsOperatorSandbox()
    this.#outpatient = options.outpatientContext
    this.#outpatientSubjectResolver = options.outpatientSubjectResolver
    this.#readPort = options.readPort
    this.registry = options.registry ?? new DiseasePackRegistry()
  }

  /**
   * 平台与专病包算子宿主执行入口；包内代码仅从已声明制品进入沙箱。
   * 宿主负责可评分输入、主体人口学、参数与结果校验，包算子另执行锁定及故障降级。
   */
  async executePackOperator(
    input: ExecuteDiseasePackOperatorInput,
    onFailure?: (failure: DiseasePackOperatorExecutionFailure) => void,
  ): Promise<PlatformOperatorResult> {
    return this.#executePackOperator(input, undefined, onFailure)
  }

  async #executePackOperator(
    input: ExecuteDiseasePackOperatorInput,
    ledger?: ClinicalFactLedger,
    onFailure?: (failure: DiseasePackOperatorExecutionFailure) => void,
  ): Promise<PlatformOperatorResult> {
    const asOfParsed = isoDateTimeWithOffsetSchema.safeParse(input.asOf)
    if (!asOfParsed.success) {
      throw new DiseasePackRuntimeError(
        'INVALID_INPUT',
        `判断时点 asOf 必须为带时区偏移的 ISO 时间戳（收到 ${input.asOf}）`,
        400,
      )
    }
    const asOf = asOfParsed.data
    if (input.packId === undefined) {
      const matches = listPlatformOperators().filter(op => op.id === input.operatorId && (input.operatorVersion === undefined || op.version === input.operatorVersion))
      if (matches.length !== 1) {
        throw new DiseasePackRuntimeError(
          matches.length === 0 ? 'DISEASE_PACK_OPERATOR_NOT_FOUND' : 'DISEASE_PACK_OPERATOR_AMBIGUOUS',
          `平台算子 ${input.operatorId}@${input.operatorVersion ?? '*'} 无法唯一解析`,
          matches.length === 0 ? 404 : 400,
        )
      }
      return this.#executePlatformOperator(input, asOf, matches[0]!)
    }
    const effective = this.registry.getEffective(input.packId, input.packVersion)
    const matchingOperators = effective.pack.manifest.operators.filter((op) => (
      op.id === input.operatorId
      && (input.operatorVersion === undefined || op.version === input.operatorVersion)
    ))
    if (matchingOperators.length === 0) {
      const formulaRefs = effective.pack.formulaRefs.filter(ref => ref.formulaId === input.operatorId && (input.operatorVersion === undefined || ref.version === input.operatorVersion))
      if (formulaRefs.length > 1) {
        throw new DiseasePackRuntimeError('DISEASE_PACK_OPERATOR_AMBIGUOUS', `公式 ${input.operatorId} 存在多个版本，请显式指定 operatorVersion`, 400)
      }
      if (formulaRefs.length === 1) {
        const ref = formulaRefs[0]!
        const operator = getPlatformOperator(ref.formulaId, ref.version)
        if (operator !== undefined) return this.#executePlatformOperator(input, asOf, operator)
      }
      const opLabel = input.operatorVersion === undefined
        ? input.operatorId
        : `${input.operatorId}@${input.operatorVersion}`
      throw new DiseasePackRuntimeError(
        'DISEASE_PACK_OPERATOR_NOT_FOUND',
        `专病包 ${input.packId}@${input.packVersion} 未声明算子 ${opLabel}`,
        404,
      )
    }
    if (matchingOperators.length > 1) {
      throw new DiseasePackRuntimeError(
        'DISEASE_PACK_OPERATOR_AMBIGUOUS',
        `专病包 ${input.packId}@${input.packVersion} 存在多个版本的算子 ${input.operatorId}，请显式指定 operatorVersion`,
        400,
      )
    }
    const declaration = matchingOperators[0]!
    const resolvedParams = resolveOperatorParams(declaration, input.params)

    if (this.registry.isOperatorDisabled(input.packId, input.packVersion, declaration.id, declaration.version)) {
      const previous = this.registry.getPackDegradation(input.packId, input.packVersion)?.operators
        .find(operator => operator.operatorId === declaration.id && operator.operatorVersion === declaration.version)
      if (previous !== undefined) onFailure?.({
        reason: previous.reason, deterministic: previous.reason !== 'cpu-budget-exceeded' && previous.reason !== 'wall-clock-timeout',
        detail: previous.detail ?? 'Operator disabled after prior failure',
      })
      return { kind: 'unavailable', reason: 'operator-failed' }
    }

    const nowIso = this.#now().toISOString()
    const failOperator = (failure: {
      readonly detail: string
      readonly deterministic: boolean
      readonly reason: DiseasePackOperatorFailureReason
    }, metrics?: Pick<DiseasePackOperatorExecutionFailure, 'durationMs' | 'cpuTimeMs' | 'interruptTicks' | 'cacheHit'>): PlatformOperatorResult => {
      this.registry.recordOperatorFailure(input.packId, input.packVersion, declaration.id, declaration.version, {
        ...failure,
        nowIso,
      })
      onFailure?.({ ...failure, ...metrics })
      return { kind: 'unavailable', reason: 'operator-failed' }
    }

    const sourceBytes = this.registry.getOperatorSourceBytes(input.packId, input.packVersion, declaration.entryFile)
    if (sourceBytes === undefined) {
      return failOperator({
        detail: `Operator source file '${declaration.entryFile}' is missing from pack artifact`,
        deterministic: true,
        reason: 'lock-mismatch',
      })
    }

    const actualSha256 = sha256HexBytes(sourceBytes)
    if (actualSha256 !== declaration.sha256) {
      return failOperator({
        detail: `Operator ${declaration.id}@${declaration.version} SHA-256 mismatch (expected ${declaration.sha256}, actual ${actualSha256})`,
        deterministic: true,
        reason: 'lock-mismatch',
      })
    }

    const lockCheck = this.registry.verifyAndRecordOperatorLock(input.packId, declaration, actualSha256)
    if (!lockCheck.ok) {
      return failOperator({
        detail: lockCheck.detail,
        deterministic: true,
        reason: 'lock-mismatch',
      })
    }

    let sourceCode: string
    try {
      sourceCode = operatorSourceUtf8Decoder.decode(sourceBytes)
    } catch {
      return failOperator({
        detail: `Operator source '${declaration.entryFile}' contains invalid UTF-8 bytes`,
        deterministic: true,
        reason: 'compile-error',
      })
    }

    const comparisonDeclarations = (effective.pack.manifest.comparisons ?? []).filter(ref => ref.operatorRef.id === declaration.id && ref.operatorRef.version === declaration.version)
    const comparisonCodes = new Set(comparisonDeclarations.map(ref => ref.itemCode))
    const builtInput = this.#buildOperatorInput(input, asOf, declaration, resolvedParams,
      declaration.outputKind === 'comparison' ? facts => facts.filter(fact => comparisonCodes.has(resolveCanonicalItemCode(fact.itemCode.code))) : undefined,
      false, ledger)
    const operatorInput = declaration.outputKind !== 'comparison' ? builtInput : {
      ...builtInput,
      facts: builtInput.facts.map(fact => ({ ...fact,
        itemCode: { ...fact.itemCode, code: resolveCanonicalItemCode(fact.itemCode.code) },
        effectiveAt: fact.effectiveAt === null ? null : new Date(fact.effectiveAt).toISOString(),
      })),
    }

    const outcome = await this.#operatorSandbox.execute({
      expectedOutputKind: declaration.outputKind,
      input: operatorInput,
      operatorId: declaration.id,
      operatorVersion: declaration.version,
      packContentHash: effective.contentHash,
      packId: input.packId,
      packVersion: input.packVersion,
      sourceCode,
    })

    if (outcome.ok) {
      if (outcome.result.kind === 'comparison') {
        const result = outcome.result
        const valid = comparisonCodes.has(result.itemCode) && [result.baseline, result.latest].every(point => {
          const fact = operatorInput.facts.find(fact => fact.factId === point.factId)
          const quantity = fact?.value.normalizedValue
          return fact?.presence === 'present' && fact.itemCode.code === result.itemCode && fact.effectiveAt === point.measuredAt
            && typeof quantity === 'object' && quantity !== null && 'value' in quantity
            && quantity.value === point.value && quantity.unit === result.unit
        }) && isBeforeCutoff(result.baseline.measuredAt, result.latest.measuredAt)
        if (!valid) return failOperator({ detail: 'Comparison does not match the normalized input facts or declared item', deterministic: true, reason: 'output-invalid' })
      }
      this.registry.recordOperatorSuccess(input.packId, input.packVersion, declaration.id, declaration.version)
      return this.#applyFindingAnchors(input, asOf, outcome.result)
    }

    const metrics = { durationMs: outcome.durationMs, interruptTicks: outcome.interruptTicks, cacheHit: outcome.cacheHit,
      ...(outcome.cpuTimeMs === undefined ? {} : { cpuTimeMs: outcome.cpuTimeMs }) }
    if (outcome.reason === 'input-too-large') {
      // 单次输入体积超限仅拒绝本次调用、不禁用算子，且打断“连续墙钟超时”计数。
      this.registry.recordOperatorSuccess(input.packId, input.packVersion, declaration.id, declaration.version)
      onFailure?.({ detail: outcome.detail, deterministic: outcome.deterministic, reason: outcome.reason, ...metrics })
      return { kind: 'unavailable', reason: 'operator-failed' }
    }

    return failOperator({
      detail: outcome.detail,
      deterministic: outcome.deterministic,
      reason: outcome.reason,
    }, metrics)
  }

  #executePlatformOperator(
    input: ExecuteDiseasePackOperatorInput,
    asOf: string,
    operator: PlatformOperatorDefinition,
  ): PlatformOperatorResult {
    const params = resolveOperatorParams(operator, input.params)
    const operatorInput = this.#buildOperatorInput(input, asOf, operator, params, facts => selectPlatformOperatorFacts(facts, operator, params), operator.formula !== undefined)
    if (input.encounterId !== undefined && operatorInput.subject?.presentation?.encounterId !== input.encounterId) return { kind: 'unavailable', reason: 'insufficient-input' }
    return this.#applyFindingAnchors(input, asOf, parsePlatformOperatorResult(operator.evaluate(operatorInput), operator.outputKind))
  }

  #applyFindingAnchors(input: ExecuteDiseasePackOperatorInput, asOf: string, result: PlatformOperatorResult): PlatformOperatorResult {
    if (result.kind !== 'lesion-correspondence') return result
    const pairKey = (from: string, to: string) => JSON.stringify([from.replace(/^Observation\//, ''), to.replace(/^Observation\//, '')].sort())
    const anchors = this.#evidence.listEffectiveClinicalFindingLinks(input.context, input.patientId, asOf)
    const byPair = new Map(anchors.map(anchor => [pairKey(anchor.earlier_observation_id, anchor.later_observation_id), anchor]))
    const covered = new Set<string>()
    const pairs = result.pairs.map(pair => {
      const key = pairKey(pair.from, pair.to)
      covered.add(key)
      const anchor = byPair.get(key)
      return anchor === undefined ? pair : { ...pair, relation: anchor.decision === 'confirmed-same' ? 'same' as const : 'different' as const }
    })
    for (const [key, anchor] of byPair) {
      if (covered.has(key)) continue
      pairs.push({ from: anchor.earlier_observation_id, to: anchor.later_observation_id, relation: anchor.decision === 'confirmed-same' ? 'same' : 'different' })
    }
    const parsed = platformOperatorResultSchema.safeParse({ kind: result.kind, pairs })
    return parsed.success ? parsed.data : { kind: 'unavailable', reason: 'insufficient-input' }
  }

  #buildOperatorInput(
    input: ExecuteDiseasePackOperatorInput,
    asOf: string,
    declaration: Pick<DiseasePackOperatorDeclaration, 'inputCategories' | 'maxInputFacts'>,
    params: PlatformOperatorInput['params'],
    selectFacts?: (facts: readonly ClinicalFact[]) => readonly ClinicalFact[],
    withScoreContext = false,
    precomputedLedger?: ClinicalFactLedger,
  ): PlatformOperatorInput {
    const ledger = precomputedLedger ?? this.#factLedger.buildInternalLedger(
      input.context,
      { id: input.patientId, kind: 'patient', patientId: input.patientId },
      { asOf, includeSuperseded: true },
    )
    const patient = this.#safeReadPatientResource(input.context, input.patientId)
    const subject = deriveOperatorSubject(patient, asOf)
    if (!withScoreContext) return { asOf, facts: selectScorableFactsForOperator(selectFacts?.(ledger.facts) ?? ledger.facts, declaration), params,
      ...(subject === undefined ? {} : { subject }) }
    const allFacts = ledger.facts.map(fact => fact.sourceContext === undefined ? fact : {
      ...fact, sourceContext: { ...fact.sourceContext,
        ageYears: deriveOperatorSubject(patient, fact.sourceContext.onsetAt ?? fact.sourceContext.measuredAt ?? fact.effectiveAt ?? asOf)?.ageYears ?? null },
    })
    const rawPresentation = this.#operatorPresentation(input, asOf, allFacts, patient)
    const reportedRiskSubjectId = rawPresentation?.kind === 'inpatient'
      ? rawPresentation.encounterId
      : rawPresentation !== undefined && allFacts.some(fact => !isReportedRiskInSubjectScope(fact, undefined))
        ? this.#outpatientSubjectResolver?.listPatientOutpatientEncounters(input.context, input.patientId)
          .find(visit => visit.encounter_id === rawPresentation.encounterId)?.case_id
        : undefined
    const reportedRiskSubject = rawPresentation !== undefined && reportedRiskSubjectId !== undefined
      ? { kind: rawPresentation.kind, id: reportedRiskSubjectId }
      : undefined
    const scopedFacts = allFacts.filter(fact => isReportedRiskInSubjectScope(fact, reportedRiskSubject))
    const facts = selectScorableFactsForOperator(selectFacts?.(scopedFacts) ?? scopedFacts, declaration)
    const historicalMeasurements = allFacts.filter(f => f.recordStatus !== 'entered-in-error'
      && f.ineligibleReasons.every(reason => reason === 'expired' || reason === 'superseded' && f.sourceContext?.vitalRevision !== undefined))
    const presentation = rawPresentation === undefined ? undefined : { ...rawPresentation,
      ...deriveAcuteMeasurementInputs(historicalMeasurements.filter(f => f.category === 'laboratory'), rawPresentation),
      ...(rawPresentation.kind !== 'inpatient' ? {} : deriveAdmissionVitalInputs(historicalMeasurements.filter(f => f.sourceContext?.vitalRevision !== undefined), rawPresentation)),
    }
    const clinicalHistory = derivePlatformClinicalHistory(allFacts.filter(f => f.recordStatus !== 'entered-in-error'
      && f.ineligibleReasons.every(reason => reason === 'expired')), subject)
    return { asOf, facts, params, ...(subject === undefined ? {} : { subject: { ...subject, clinicalHistory, ...(presentation === undefined ? {} : { presentation }) } }) }
  }

  #operatorPresentation(
    input: ExecuteDiseasePackOperatorInput,
    asOf: string,
    facts: readonly ClinicalFact[],
    patient: Record<string, unknown> | null,
  ): NonNullable<NonNullable<PlatformOperatorInput['subject']>['presentation']> | undefined {
    const encounterSchema = z.object({
      id: z.string(), status: z.string(),
      class: z.array(z.object({ coding: z.array(z.object({ code: z.string().optional() }).loose()).optional() }).loose()).optional(),
      actualPeriod: z.object({ start: z.string().optional(), end: z.string().optional() }).loose().optional(),
      period: z.object({ start: z.string().optional(), end: z.string().optional() }).loose().optional(),
    }).loose()
    const encounters: Array<z.infer<typeof encounterSchema>> = []
    const query = new URLSearchParams({ patient: `Patient/${input.patientId}`, _count: '100' })
    for (;;) {
      const page = this.#fhir.search(input.context, 'Encounter', query)
      for (const raw of page.resources) {
        const parsed = encounterSchema.safeParse(raw)
        if (parsed.success && !['planned', 'cancelled', 'entered-in-error'].includes(parsed.data.status)
          && isAtOrBeforeCutoff(parsed.data.actualPeriod?.start ?? parsed.data.period?.start, asOf)) encounters.push(parsed.data)
      }
      if (page.nextCursor === undefined) break
      query.set('_cursor', page.nextCursor)
    }
    encounters.sort((a, b) => (parseIsoTimestampMs(b.actualPeriod?.start ?? b.period?.start) ?? 0)
      - (parseIsoTimestampMs(a.actualPeriod?.start ?? a.period?.start) ?? 0) || a.id.localeCompare(b.id))
    const encounter = input.encounterId === undefined ? encounters[0] : encounters.find(e => e.id === input.encounterId)
    if (encounter === undefined) return undefined
    const startedAt = encounter.actualPeriod?.start ?? encounter.period?.start ?? null
    const kind = encounter.class?.some(c => c.coding?.some(code => code.code === 'IMP')) ? 'inpatient' : 'outpatient'
    const encounterFacts = facts.filter(f => f.sourceContext?.encounterId === encounter.id && f.presence === 'present')
    const earliest = (matching: readonly ClinicalFact[]) => matching.map(f => f.effectiveAt).filter((time): time is string => time !== null && isAtOrBeforeCutoff(time, asOf))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
    let pciDaptIndication = false
    if (kind === 'inpatient') {
      const query = new URLSearchParams({ patient: `Patient/${input.patientId}`, _count: '100' })
      const requestSchema = z.object({ status: z.string(), encounter: z.object({ reference: z.string().optional() }).loose().optional(),
        authoredOn: z.string().optional(), code: z.object({
          coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(), text: z.string().optional(),
        }).loose().optional(),
      }).loose()
      for (;;) {
        const page = this.#fhir.search(input.context, 'ServiceRequest', query)
        for (const raw of page.resources) {
          const parsed = requestSchema.safeParse(raw)
          if (!parsed.success || parsed.data.encounter?.reference !== `Encounter/${encounter.id}` || !['active', 'completed', 'on-hold'].includes(parsed.data.status)
            || parsed.data.authoredOn !== undefined && !isAtOrBeforeCutoff(parsed.data.authoredOn, asOf)) continue
          const codings = parsed.data.code?.coding ?? []
          pciDaptIndication ||= matchesCoronaryStent(codings.flatMap(c => c.code === undefined ? [] : [c.code]), [parsed.data.code?.text, ...codings.map(c => c.display)].filter(Boolean).join(' '))
        }
        if (page.nextCursor === undefined) break
        query.set('_cursor', page.nextCursor)
      }
    }
    return {
      encounterId: encounter.id, kind, startedAt, admissionAt: kind === 'inpatient' ? startedAt : null, pciDaptIndication,
      ageYears: startedAt === null ? null : deriveOperatorSubject(patient, startedAt)?.ageYears ?? null,
      earliestSurgeryAt: earliest(encounterFacts.filter(f => f.category === 'procedure' && f.sourceStatus === 'completed')),
      earliestMedicationAt: earliest(encounterFacts.filter(f => f.category === 'medication'
        && f.medicationExposure?.resourceType === 'MedicationAdministration' && f.medicationExposure.status === 'completed')),
    }
  }

  #safeReadPatientResource(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): Record<string, unknown> | null {
    try {
      const resource = this.#fhir.read(context, 'Patient', patientId)
      if (resource === null || typeof resource !== 'object' || Array.isArray(resource)) {
        return null
      }
      return resource as Record<string, unknown>
    } catch {
      return null
    }
  }

  listEnabledEffectivePacks(context: DiseasePackDeclarationContext, scope: DiseasePackDeclarationScope): readonly EffectiveDiseasePack[] {
    return this.#scopeOptions.listEnabledEffectivePacks?.(context, scope)
      ?? this.registry.listEffective().filter(entry => resolveEffectivePackStatus(entry) === 'active')
  }

  #visitScope(context: DiseasePackDeclarationContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }) {
    const resolved = subject.kind === 'outpatient'
      ? this.#outpatientSubjectResolver?.resolveOutpatientSubject(context, subject.id)
      : this.#inpatientSubjectResolver?.resolveInpatientSubject(context, subject.id)
    if (resolved === undefined || resolved.departmentId === undefined) throw new DiseasePackRuntimeError('PACK_SUBJECT_SCOPE_UNRESOLVED', '无法核验主体所属科室', 409)
    const departmentCode = this.#scopeOptions.resolveDepartmentCode?.(context, resolved.departmentId,
      'wardId' in resolved && typeof resolved.wardId === 'string' ? resolved.wardId : undefined)
    if (departmentCode === undefined) throw new DiseasePackRuntimeError('PACK_SUBJECT_SCOPE_UNRESOLVED', '主体科室不在医院目录中', 409)
    return { patientId: resolved.patientId, scope: { kind: 'department', departmentCode } as const, resolved }
  }

  selectionScope(context: DiseasePackDeclarationContext, subject: { id: string; kind: 'outpatient' | 'inpatient' }) {
    return this.#visitScope(context, subject)
  }

  enabledForVisit(context: DiseasePackDeclarationContext, subject: { id: string; kind: 'outpatient' | 'inpatient' }, packId: string) {
    return this.listEnabledEffectivePacks(context, this.#visitScope(context, subject).scope)
      .find(entry => entry.pack.manifest.id === packId)?.pack.manifest.version
  }

  declaresActionContext(context: DiseasePackDeclarationContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }, action: ClinicalPromptActionContext): boolean {
    // 医生停用主体建议后，已锁版本声明的安全质控动作仍然有效。
    return this.#subjectSnapshot(context, subject).registry.listEffective().some(effective =>
      effective.pack.actionContexts?.some(item => sameClinicalPromptActionContext(item, action)),
    )
  }

  registryForSubject(context: DiseasePackDeclarationContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }, asOf?: string): ClinicalEvidenceDiseasePackRegistryPort {
    return this.#subjectSnapshot(context, subject, asOf, true).registry
  }

  #subjectSnapshot(context: DiseasePackDeclarationContext, subject: { id: string; kind: 'outpatient' | 'inpatient' }, asOf?: string, consumption = false) {
    const bindings = new Map<string, SubjectPackBinding>()
    if (this.#scopeOptions.listEnabledEffectivePacks === undefined) return { registry: this.registry, bindings }
    const { scope, patientId } = this.#visitScope(context, subject)
    const locked = this.#bindings?.listLocked(context, { subjectKind: subject.kind, subjectId: subject.id }, patientId) ?? []
    // 版本自首次绑定起锁定；后续手工选择不能提前作用于历史时点。
    const pinned = asOf === undefined ? locked : locked.filter(row => isAtOrBeforeCutoff(row.createdAt, asOf))
    for (const row of pinned) {
      if (asOf === undefined || isAtOrBeforeCutoff(row.updatedAt, asOf)) bindings.set(row.packId, row)
    }
    const excluded = new Set<string>()
    for (const row of this.#bindings?.listEnrollments(context, patientId) ?? []) {
      if (row.status !== 'active' && !bindings.has(row.packId) && (asOf === undefined || isAtOrBeforeCutoff(row.updatedAt, asOf))) excluded.add(row.packId)
    }
    if (consumption) {
      for (const row of bindings.values()) if (row.status !== 'adopted') excluded.add(row.packId)
    }
    return { registry: this.#scopeRegistry(context, scope, pinned, excluded), bindings }
  }

  registryForContext(context: DiseasePackDeclarationContext): ClinicalEvidenceDiseasePackRegistryPort {
    return this.#scopeOptions.listEnabledEffectivePacks === undefined ? this.registry : this.#scopeRegistry(context, { kind: 'hospital' })
  }

  #scopeRegistry(context: DiseasePackDeclarationContext, scope: DiseasePackDeclarationScope, locked: SubjectPackBinding[] = [], excluded = new Set<string>()): ClinicalEvidenceDiseasePackRegistryPort {
    const selected = new Map(this.listEnabledEffectivePacks(context, scope).map(entry => [entry.pack.manifest.id, entry]))
    for (const row of locked) {
      if (this.registry.startupDemotionReasons(row.packId, row.packVersion) !== undefined) {
        // 锁定版本被降级时，同包的当前启用版本也不能替代它。
        selected.delete(row.packId)
      } else {
        selected.set(row.packId, this.registry.getEffective(row.packId, row.packVersion))
      }
    }
    for (const id of excluded) selected.delete(id)
    const entries = [...selected.keys()].sort().map(id => selected.get(id)!)
    const find = (id: string, version?: string) => {
      const entry = selected.get(id)
      return version === undefined || entry?.pack.manifest.version === version ? entry : undefined
    }
    return {
      listEffective: () => entries,
      getEffective: (id, version) => {
        const entry = find(id, version)
        if (entry === undefined) throw new DiseasePackRuntimeError('DISEASE_PACK_NOT_FOUND', `范围内未启用专病包 ${id}`, 404)
        return entry
      },
      hasPack: (id, version) => find(id, version) !== undefined,
      getOrComputeDerived: (namespace, effective, compute) => this.registry.getOrComputeDerived(namespace, effective, compute),
      getPackDegradation: (id, version) => this.registry.getPackDegradation(id, version),
      resolvePackVocabulary: effective => this.registry.resolvePackVocabulary(effective),
    }
  }

  attachOutpatientSubjectResolver(resolver: OutpatientSubjectResolverPort | undefined): void {
    this.#outpatientSubjectResolver = resolver
  }

  attachInpatientSubjectResolver(resolver: InpatientSubjectResolverPort | undefined): void {
    this.#inpatientSubjectResolver = resolver
  }

  listCatalog(context: ActorContext, subject?: { id: string; kind: 'outpatient' | 'inpatient' }, inpatient?: DsapInpatientHost): DiseasePackCatalogList {
    try {
      if (!['administrator', 'outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'medical-records'].includes(context.roleCode)) {
        throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '当前岗位无权读取已注册专病包目录', 403)
      }
      if (subject?.kind === 'outpatient') {
        this.#outpatient.requireDoctorCase(context, subject.id)
        if (this.#outpatient.assertCaseReadable !== undefined) this.#outpatient.assertCaseReadable(context, subject.id)
        else this.#outpatient.assertCaseResponsibility(context, subject.id)
      } else if (subject?.kind === 'inpatient') {
        if (inpatient === undefined) throw new DiseasePackRuntimeError('PACK_SUBJECT_SCOPE_UNRESOLVED', '住院主体解析能力未装配', 409)
        inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
        inpatient.readAdmissionBinding(context, subject.id)
      }
      const registry = subject === undefined ? this.registryForContext(context) : this.#subjectSnapshot(context, subject).registry
      const catalog = this.registry.listCatalogSummaries(registry.listEffective())
      this.#commands.auditRead(context, 'catalog.disease-packs.list', { subject }, 'success')
      return catalog
    } catch (error) {
      try { this.#commands.auditRead(context, 'catalog.disease-packs.list', {}, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  async readOutpatientPacks(context: ActorContext, caseId: string): Promise<DiseasePackRuntimeBundle> {
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const caseRow = this.#readOutpatientCaseRow(context, caseId)
      const asOf = this.#outpatient.virtualTime(context)
      const subject = { id: caseId, kind: 'outpatient' as const, patientId: caseRow.patient_id }
      const bundle = await this.#evaluateAllPacks(context, subject, asOf)
      this.#commands.auditRead(context, 'doctor.case.disease-packs.read', { caseId }, 'success')
      return bundle
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.disease-packs.read', { caseId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  async readInpatientPacks(inpatient: DsapInpatientHost, context: ActorContext, admissionId: string): Promise<DiseasePackRuntimeBundle> {
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const asOf = inpatient.virtualTime(context)
      const subject = { id: admissionId, kind: 'inpatient' as const, patientId: binding.patientId }
      const bundle = await this.#evaluateAllPacks(context, subject, asOf)
      inpatient.commands.auditRead(context, 'inpatient.disease-packs.read', { admissionId }, 'success')
      return bundle
    } catch (error) {
      try { inpatient.commands.auditRead(context, 'inpatient.disease-packs.read', { admissionId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  toggleOutpatientPack(
    context: ActorContext,
    caseId: string,
    packId: string,
    rawBody: unknown,
    idempotencyKey: string,
  ) {
    const body = diseasePackToggleBodySchema.parse(rawBody)
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.requireDoctorCase(context, caseId)
        this.#outpatient.assertCaseResponsibility(context, caseId)
      },
      context,
      dataSchema: diseasePackToggleReceiptDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { caseId, packId, ...body },
      beforeReplay: () => this.#bindings?.assertHumanDoctor(context),
      operation: 'doctor.case.disease-packs.toggle',
    }, () => {
      const caseRow = this.#readOutpatientCaseRow(context, caseId)
      const now = this.#outpatient.virtualTime(context)
      return this.#applyOverrideAndAuditStage(context, { id: caseId, kind: 'outpatient', patientId: caseRow.patient_id }, packId, body, now)
    })
  }

  toggleInpatientPack(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    packId: string,
    rawBody: unknown,
    idempotencyKey: string,
  ) {
    const body = diseasePackToggleBodySchema.parse(rawBody)
    return inpatient.commands.execute({
      authorize: () => {
        inpatient.assertRole(context, ['inpatient-doctor'])
        inpatient.assertNotArchived(context, admissionId)
        inpatient.orders.assertAdmitted(context, admissionId)
      },
      context,
      dataSchema: diseasePackToggleReceiptDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { admissionId, packId, ...body },
      beforeReplay: () => this.#bindings?.assertHumanDoctor(context),
      operation: 'inpatient.disease-packs.toggle',
    }, () => {
      const binding = inpatient.admissionBinding(context, admissionId)
      const now = inpatient.virtualTime(context)
      return this.#applyOverrideAndAuditStage(context, { id: admissionId, kind: 'inpatient', patientId: binding.patientId }, packId, body, now)
    })
  }

  readOutpatientTaskReadiness(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): DiseasePackTaskReadinessResult {
    const auditInput = { caseId, packId, taskId }
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const effective = this.registryForSubject(context, { id: caseId, kind: 'outpatient' }).getEffective(packId)
      const caseRow = this.#readOutpatientCaseRow(context, caseId)
      const asOf = this.#outpatient.virtualTime(context)
      const ledger = this.#factLedger.buildInternalLedger(
        context,
        { id: caseId, kind: 'outpatient', patientId: caseRow.patient_id },
        { asOf, includeSuperseded: false },
      )
      const vocabulary = this.#resolvePackVocabulary(effective, context)
      const readiness = diseasePackTaskReadinessResultSchema.parse(
        evaluateTaskReadiness(effective, taskId, ledger, { asOf, vocabulary }),
      )
      this.#commands.auditRead(context, 'doctor.case.disease-pack-task-readiness.read', auditInput, 'success')
      return readiness
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.disease-pack-task-readiness.read', auditInput, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  readInpatientTaskReadiness(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): DiseasePackTaskReadinessResult {
    const auditInput = { admissionId, packId, taskId }
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const effective = this.registryForSubject(context, { id: admissionId, kind: 'inpatient' }).getEffective(packId)
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const asOf = inpatient.virtualTime(context)
      const ledger = this.#factLedger.buildInternalLedger(
        context,
        { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
        { asOf, includeSuperseded: false },
      )
      const vocabulary = this.#resolvePackVocabulary(effective, context)
      const readiness = diseasePackTaskReadinessResultSchema.parse(
        evaluateTaskReadiness(effective, taskId, ledger, { asOf, vocabulary }),
      )
      inpatient.commands.auditRead(context, 'inpatient.disease-pack-task-readiness.read', auditInput, 'success')
      return readiness
    } catch (error) {
      try { inpatient.commands.auditRead(context, 'inpatient.disease-pack-task-readiness.read', auditInput, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  readOutpatientTaskFacts(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): DiseasePackTaskFactsResponse {
    const auditInput = { caseId, packId, taskId }
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const effective = this.registryForSubject(context, { id: caseId, kind: 'outpatient' }).getEffective(packId)
      const caseRow = this.#readOutpatientCaseRow(context, caseId)
      const asOf = this.#outpatient.virtualTime(context)
      const ledger = this.#factLedger.buildInternalLedger(
        context,
        { id: caseId, kind: 'outpatient', patientId: caseRow.patient_id },
        { asOf, includeSuperseded: false },
      )
      const response = this.#buildTaskFactsResponse(context, effective, taskId, ledger, asOf)
      this.#commands.auditRead(context, 'doctor.case.disease-pack-task-facts.read', auditInput, 'success')
      return response
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.disease-pack-task-facts.read', auditInput, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  readInpatientTaskFacts(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): DiseasePackTaskFactsResponse {
    const auditInput = { admissionId, packId, taskId }
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor'])
      const effective = this.registryForSubject(context, { id: admissionId, kind: 'inpatient' }).getEffective(packId)
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const asOf = inpatient.virtualTime(context)
      const ledger = this.#factLedger.buildInternalLedger(
        context,
        { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
        { asOf, includeSuperseded: false },
      )
      const response = this.#buildTaskFactsResponse(context, effective, taskId, ledger, asOf)
      inpatient.commands.auditRead(context, 'inpatient.disease-pack-task-facts.read', auditInput, 'success')
      return response
    } catch (error) {
      try { inpatient.commands.auditRead(context, 'inpatient.disease-pack-task-facts.read', auditInput, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  authorizePackToolInvocation(input: {
    context: ActorContext
    subjectKind: 'outpatient' | 'inpatient'
    subjectId: string
    packId: string
    rawBody: unknown
    inpatient?: DsapInpatientHost
  }): { auditId: string; authorized: true; operationId: string; packId: string } {
    const body = diseasePackToolAuthorizeBodySchema.parse(input.rawBody)
    let patientId: string
    let asOf: string

    if (input.subjectKind === 'outpatient') {
      this.#outpatient.requireDoctorCase(input.context, input.subjectId)
      this.#outpatient.assertCaseResponsibility(input.context, input.subjectId)
      patientId = this.#readOutpatientCaseRow(input.context, input.subjectId).patient_id
      asOf = this.#outpatient.virtualTime(input.context)
    } else {
      if (input.inpatient === undefined) {
        throw new Error('InpatientService is required for inpatient pack tool authorization')
      }
      input.inpatient.assertReadRole(input.context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      patientId = input.inpatient.readAdmissionBinding(input.context, input.subjectId).patientId
      asOf = input.inpatient.virtualTime(input.context)
    }

    const { registry, bindings } = this.#subjectSnapshot(input.context, { id: input.subjectId, kind: input.subjectKind })
    const effective = registry.getEffective(input.packId)
    const vocabulary = this.#resolvePackVocabulary(effective, input.context)
    const subject = { id: input.subjectId, kind: input.subjectKind, patientId }
    const ledger = this.#factLedger.buildInternalLedger(input.context, subject, { asOf, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(input.context, patientId)
    const override = this.#loadOverride(bindings.get(input.packId))
    const activation = this.#resolveActivation(
      effective,
      ledger,
      encounterMap,
      override,
      vocabulary,
      asOf,
    )

    if (!activation.active) {
      this.#commands.auditRead(input.context, 'DSAP_TOOL_POLICY_DENIED', {
        actionTag: body.actionTag ?? null,
        operationId: body.operationId,
        packId: input.packId,
        reason: activation.activationReason,
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
      }, 'failed')
      throw new DiseasePackRuntimeError(
        'DSAP_PACK_INACTIVE',
        `专病包 ${input.packId} 当前未激活（${activation.activationReason}），拒绝执行 ${body.operationId}`,
        409,
        'DSAP_TOOL_POLICY_DENIED',
      )
    }

    const forbidden = new Set(effective.effectiveForbiddenActions)
    const allowed = new Set(effective.effectiveAllowedTools)
    if (
      forbidden.has(body.operationId)
      || (body.actionTag !== undefined && forbidden.has(body.actionTag))
      || !allowed.has(body.operationId)
    ) {
      this.#commands.auditRead(input.context, 'DSAP_TOOL_POLICY_DENIED', {
        actionTag: body.actionTag ?? null,
        operationId: body.operationId,
        packId: input.packId,
        reason: 'tool-not-permitted',
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
      }, 'failed')
      throw new DiseasePackRuntimeError(
        'DSAP_TOOL_POLICY_DENIED',
        `专病包 ${input.packId} 工具策略禁止执行 ${body.operationId}`,
        403,
        'DSAP_TOOL_POLICY_DENIED',
      )
    }

    this.#commands.auditRead(input.context, 'DSAP_TOOL_POLICY_AUTHORIZED', {
      actionTag: body.actionTag ?? null,
      operationId: body.operationId,
      packId: input.packId,
      subjectId: input.subjectId,
      subjectKind: input.subjectKind,
    }, 'success')
    const latestAuditId = this.#findLatestAuditId(input.context, 'DSAP_TOOL_POLICY_AUTHORIZED')

    return {
      auditId: latestAuditId,
      authorized: true,
      operationId: body.operationId,
      packId: input.packId,
    }
  }

  /**
   * Enforce mandatory/pack/hospital forbiddenActions and allowedTools whitelist across all
   * active packs even when an Agent tool call omits `packId`.
   */
  enforceActivePacksToolPolicy(input: {
    context: ActorContext
    subjectKind: 'outpatient' | 'inpatient'
    subjectId: string
    operationId: string
    actionTag?: string
    inpatient?: DsapInpatientHost
  }): void {
    const { registry, bindings } = this.#subjectSnapshot(input.context, { id: input.subjectId, kind: input.subjectKind })
    const effectiveList = registry.listEffective()
    if (effectiveList.length === 0) return

    const hasNonDraft = effectiveList.some(entry => resolveEffectivePackStatus(entry) !== 'draft')
    if (!hasNonDraft && ![...bindings.values()].some(row => row.status === 'adopted')) return

    const patientId = input.subjectKind === 'outpatient'
      ? this.#findOutpatientCasePatientId(input.context, input.subjectId)
      : this.#findInpatientAdmissionPatientId(input.context, input.subjectId)
    if (patientId === undefined) return
    const asOf = input.subjectKind === 'inpatient' && input.inpatient !== undefined
      ? input.inpatient.virtualTime(input.context)
      : this.#outpatient.virtualTime(input.context)

    const subject = { id: input.subjectId, kind: input.subjectKind, patientId }
    const ledger = this.#factLedger.buildInternalLedger(input.context, subject, { asOf, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(input.context, patientId)

    const activeEntries: EffectiveDiseasePack[] = []
    for (const effective of effectiveList) {
      const override = this.#loadOverride(bindings.get(effective.pack.manifest.id))
      const vocabulary = this.#resolvePackVocabulary(effective, input.context)
      const activation = this.#resolveActivation(
        effective,
        ledger,
        encounterMap,
        override,
        vocabulary,
        asOf,
      )
      if (!activation.active) continue
      activeEntries.push(effective)

      const forbidden = new Set(effective.effectiveForbiddenActions)
      if (forbidden.has(input.operationId) || (input.actionTag !== undefined && forbidden.has(input.actionTag))) {
        this.#commands.auditRead(input.context, 'DSAP_TOOL_POLICY_DENIED', {
          actionTag: input.actionTag ?? null,
          operationId: input.operationId,
          packId: effective.pack.manifest.id,
          reason: 'active-pack-forbidden-action',
          subjectId: input.subjectId,
          subjectKind: input.subjectKind,
        }, 'failed')
        throw new DiseasePackRuntimeError(
          'DSAP_TOOL_POLICY_DENIED',
          `已激活专病包 ${effective.pack.manifest.id} 工具安全策略禁止执行 ${input.operationId}`,
          403,
          'DSAP_TOOL_POLICY_DENIED',
        )
      }
    }

    if (activeEntries.length > 0) {
      const allowedUnion = new Set(activeEntries.flatMap(entry => [...entry.effectiveAllowedTools]))
      if (!allowedUnion.has(input.operationId)) {
        const primaryPackId = activeEntries[0]!.pack.manifest.id
        this.#commands.auditRead(input.context, 'DSAP_TOOL_POLICY_DENIED', {
          actionTag: input.actionTag ?? null,
          operationId: input.operationId,
          packId: primaryPackId,
          reason: 'active-pack-tool-not-in-whitelist',
          subjectId: input.subjectId,
          subjectKind: input.subjectKind,
        }, 'failed')
        throw new DiseasePackRuntimeError(
          'DSAP_TOOL_POLICY_DENIED',
          `操作 ${input.operationId} 不在当前已激活专病包允许的工具白名单中`,
          403,
          'DSAP_TOOL_POLICY_DENIED',
        )
      }
    }
  }

  /**
   * Evaluate 3-tier task readiness across active packs for the subject's current stage tasks.
   */
  evaluateSubjectStageReadiness(input: {
    auditBlockedOperation?: string
    context: ActorContext
    relevantCategory?: ClinicalFactCategory
    subjectKind: 'outpatient' | 'inpatient'
    subjectId: string
    inpatient?: DsapInpatientHost
  }): {
    annotations: string[]
    blocked: boolean
    missingCriticalLabels: string[]
    readinessResults: DiseasePackTaskReadinessResult[]
  } {
    const { registry, bindings } = this.#subjectSnapshot(input.context, { id: input.subjectId, kind: input.subjectKind })
    const effectiveList = registry.listEffective()
    if (effectiveList.length === 0) {
      return { annotations: [], blocked: false, missingCriticalLabels: [], readinessResults: [] }
    }

    let patientId: string | undefined
    let asOf: string
    if (input.subjectKind === 'outpatient') {
      patientId = this.#findOutpatientCasePatientId(input.context, input.subjectId)
      asOf = this.#outpatient.virtualTime(input.context)
    } else {
      if (input.inpatient === undefined) {
        return { annotations: [], blocked: false, missingCriticalLabels: [], readinessResults: [] }
      }
      patientId = input.inpatient.readAdmissionBinding(input.context, input.subjectId).patientId
      asOf = input.inpatient.virtualTime(input.context)
    }

    if (patientId === undefined) {
      return { annotations: [], blocked: false, missingCriticalLabels: [], readinessResults: [] }
    }

    const subject = { id: input.subjectId, kind: input.subjectKind, patientId }
    const ledger = this.#factLedger.buildInternalLedger(input.context, subject, { asOf, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(input.context, patientId)

    const readinessResults: DiseasePackTaskReadinessResult[] = []
    const annotations: string[] = []
    const missingCriticalLabels: string[] = []
    let blocked = false

    for (const effective of effectiveList) {
      const override = this.#loadOverride(bindings.get(effective.pack.manifest.id))
      const vocabulary = this.#resolvePackVocabulary(effective, input.context)
      const activation = this.#resolveActivation(
        effective,
        ledger,
        encounterMap,
        override,
        vocabulary,
        asOf,
      )
      if (!activation.active) continue

      const stageState = evaluatePackStages(effective, ledger, { asOf, vocabulary })
      const stage = stageState.currentStageId === null
        ? undefined
        : effective.pack.stages.find(item => item.id === stageState.currentStageId)
      const taskIds = stage !== undefined
        ? stage.taskIds
        : effective.pack.stages.length === 0
          ? effective.pack.readinessTasks.map(t => t.taskId)
          : []

      for (const taskId of taskIds) {
        const declaration = effective.pack.readinessTasks.find(task => task.taskId === taskId)
        if (declaration === undefined) continue
        if (
          input.relevantCategory !== undefined
          && declaration.relevantCategories !== undefined
          && declaration.relevantCategories.length > 0
          && !declaration.relevantCategories.includes(input.relevantCategory)
        ) {
          continue
        }
        const res = evaluateTaskReadiness(effective, taskId, ledger, { asOf, vocabulary })
        readinessResults.push(res)
        if (!res.canProceed) {
          blocked = true
          missingCriticalLabels.push(...res.missingCriticalItems.map(item => item.labelZh))
        }
        annotations.push(...res.annotations)
      }
    }

    if (blocked && input.auditBlockedOperation !== undefined) {
      this.#commands.auditRead(input.context, 'DSAP_TASK_READINESS_BLOCKED', {
        missingCriticalLabels: [...new Set(missingCriticalLabels)],
        operationId: input.auditBlockedOperation,
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
      }, 'failed')
    }

    return {
      annotations: [...new Set(annotations)],
      blocked,
      missingCriticalLabels: [...new Set(missingCriticalLabels)],
      readinessResults,
    }
  }

  /**
   * Evaluate readiness gates across all active disease packs for an inpatient guideline advice task
   * (e.g. PCI pre-op creatinine red line + smoking-status secondary annotation).
   */
  evaluateGuidelineAdviceTaskReadiness(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    topicId: string,
    requestId: string | null,
  ): {
    annotations: string[]
    blocked: boolean
    missingLabels: string[]
    readinessResults: DiseasePackTaskReadinessResult[]
  } {
    const { registry, bindings } = this.#subjectSnapshot(context, { id: admissionId, kind: 'inpatient' })
    const effectiveList = registry.listEffective()
    const matchingTaskIdsByPack = new Map<string, string[]>()
    for (const entry of effectiveList) {
      const hasTopicTask = entry.pack.readinessTasks.some(task => task.taskId === topicId)
      const stageTaskIds = requestId !== null
        ? entry.pack.stages
            .filter(stage => stage.topicIds.includes(topicId))
            .flatMap(stage => stage.taskIds)
            .filter(taskId => entry.pack.readinessTasks.some(task => task.taskId === taskId))
        : []
      const matchingTasks = hasTopicTask
        ? [topicId]
        : [...new Set(stageTaskIds)]
      if (matchingTasks.length > 0) {
        matchingTaskIdsByPack.set(entry.pack.manifest.id, matchingTasks)
      }
    }
    if (matchingTaskIdsByPack.size === 0) {
      return { annotations: [], blocked: false, missingLabels: [], readinessResults: [] }
    }

    const binding = inpatient.readAdmissionBinding(context, admissionId)
    const asOf = inpatient.virtualTime(context)
    const subject = { id: admissionId, kind: 'inpatient' as const, patientId: binding.patientId }
    const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(context, binding.patientId)

    const readinessResults: DiseasePackTaskReadinessResult[] = []
    const annotations: string[] = []
    const missingLabels: string[] = []
    let blocked = false

    for (const entry of effectiveList) {
      const taskIds = matchingTaskIdsByPack.get(entry.pack.manifest.id)
      if (!taskIds) continue
      const override = this.#loadOverride(bindings.get(entry.pack.manifest.id))
      const vocabulary = this.#resolvePackVocabulary(entry, context)
      const activation = this.#resolveActivation(entry, ledger, encounterMap, override, vocabulary, asOf)
      if (!activation.active) continue
      for (const taskId of taskIds) {
        const res = evaluateTaskReadiness(entry, taskId, ledger, { asOf, vocabulary })
        readinessResults.push(res)
        if (!res.canProceed) {
          blocked = true
          missingLabels.push(...res.missingCriticalItems.map(item => item.labelZh))
        }
        annotations.push(...res.annotations)
      }
    }

    return {
      annotations: [...new Set(annotations)],
      blocked,
      missingLabels: [...new Set(missingLabels)],
      readinessResults,
    }
  }

  resolvePackVocabularyForContext(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    effective: EffectiveDiseasePack,
  ): ConceptVocabulary {
    return this.#commands.memoizePreviewRead(this, JSON.stringify([
      'vocabulary', context.workspaceId, context.epoch, effective.pack.manifest.id,
      effective.pack.manifest.version, effective.contentHash, effective.hospitalOverlay,
    ]), () => this.#resolvePackVocabularyForContext(context, effective))
  }

  #resolvePackVocabularyForContext(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    effective: EffectiveDiseasePack,
  ): ConceptVocabulary {
    const base = this.registry.resolvePackVocabulary(effective)
    const merged = mergePersistedHospitalConceptMappings({
      baseHospitalLayer: effective.hospitalOverlay?.conceptVocabulary,
      conceptMappings: this.#conceptMappings,
      context,
      knownNodeCodes: new Set(base.nodes.map(node => node.code)),
    })
    if (!merged.changed || merged.hospitalLayer === undefined) {
      return base
    }
    return resolveEffectiveConceptVocabulary({
      hospitalLayer: merged.hospitalLayer,
      ...(effective.pack.conceptVocabulary === undefined ? {} : { packLayer: effective.pack.conceptVocabulary }),
    })
  }

  #resolvePackVocabulary(
    effective: EffectiveDiseasePack,
    context?: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ConceptVocabulary {
    return context === undefined
      ? this.registry.resolvePackVocabulary(effective)
      : this.resolvePackVocabularyForContext(context, effective)
  }

  #buildTaskFactsResponse(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    effective: EffectiveDiseasePack,
    taskId: string,
    ledger: ClinicalFactLedger,
    asOf: string,
  ): DiseasePackTaskFactsResponse {
    try {
      const vocabulary = this.#resolvePackVocabulary(effective, context)
      const readiness = evaluateTaskReadiness(effective, taskId, ledger, { asOf, vocabulary })
      const scopedLedger = filterLedgerForTaskView(effective, taskId, ledger)
      const declaredItemCodes = collectDeclaredTaskItemCodes(effective, taskId)
      return diseasePackTaskFactsResponseSchema.parse({
        declaredItemCodes,
        ledger: scopedLedger,
        packId: effective.pack.manifest.id,
        readiness,
        taskId,
      })
    } catch (error) {
      if (error instanceof DiseasePackValidationError && error.code === 'TASK_NOT_FOUND_IN_PACK') {
        throw new DiseasePackRuntimeError('TASK_NOT_FOUND_IN_PACK', error.message, 404)
      }
      throw error
    }
  }

  #applyOverrideAndAuditStage(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    packId: string,
    body: DiseasePackToggleBody,
    now: string,
  ) {
    const { registry, bindings } = this.#subjectSnapshot(context, subject)
    const effective = registry.getEffective(packId)
    const prior = bindings.get(packId)
    const replacement = body.replace
    if (replacement && (subject.kind !== 'outpatient' || body.overrideMode !== 'enabled' || replacement.packId === packId)) {
      throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '更换须选择另一个门诊专病包', 422)
    }
    if (subject.kind === 'outpatient' && body.overrideMode === 'enabled' && prior?.status === 'adopted' && !replacement) {
      this.#bindings?.assertHumanDoctor(context)
      const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf: now, includeSuperseded: false })
      const data = this.#evaluateSinglePack(context, effective, ledger, this.#resolveEncounterMap(context, subject.patientId), this.#loadOverride(prior), now)
      return { data, effects: [] }
    }
    const currentVersion = prior?.revision ?? 0
    if (body.expectedVersion !== currentVersion) {
      throw new DiseasePackRuntimeError(
        'PACK_BINDING_REV_CONFLICT',
        '缺少期望修订或修订已变化，请重新读取专病包',
        409,
      )
    }

    if (!this.#bindings) throw new DiseasePackRuntimeError('MODULE_DISABLED', '主体采用能力未装配', 503)
    const previous = replacement && bindings.get(replacement.packId)
    if (replacement && (previous?.status !== 'adopted' || previous.revision !== replacement.expectedVersion || prior?.status === 'adopted')) {
      throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '原专病包已变化，请刷新后重新选择', 409)
    }
    const capability = 'longitudinal-enrollment-and-multi-pack'
    const demoProfile = this.#scopeOptions.demoProfile
    if (subject.kind === 'outpatient' && body.overrideMode === 'enabled'
      && effective.pack.manifest.packType !== 'recognition'
      && demoProfile && isDemoProfileCapabilityDisabled(demoProfile, capability)) {
      const hasOtherAdoptedManagementPack = [...bindings.values()].some(row => {
        if (row.status !== 'adopted' || row === previous) return false
        const adoptedPack = registry.hasPack(row.packId, row.packVersion)
          ? registry.getEffective(row.packId, row.packVersion)
          : this.registry.hasPack(row.packId, row.packVersion)
            ? this.registry.getEffective(row.packId, row.packVersion)
            : undefined
        return adoptedPack === undefined || adoptedPack.pack.manifest.packType !== 'recognition'
      })
      if (hasOtherAdoptedManagementPack) {
        throw new DemoProfileCapabilityError({ demoProfile, capability, message: '首期演示每次就诊只能启用一个专病包，请刷新后选择“更换”。' })
      }
    }
    // 两个绑定共用 Command 事务，任一写入失败都会回滚。
    const disabled = previous && this.#bindings.applySubject(context, {
      patientId: subject.patientId, subjectKind: subject.kind, subjectId: subject.id,
      packId: previous.packId, packVersion: previous.packVersion, expectedRevision: previous.revision,
      reason: '医生更换专病包',
    }, 'disabled')
    if (disabled) bindings.set(disabled.packId, disabled)
    const binding = this.#bindings.applySubject(context, {
      patientId: subject.patientId, subjectKind: subject.kind, subjectId: subject.id, packId, packVersion: effective.pack.manifest.version,
      expectedRevision: prior?.revision ?? 0,
      reason: body.note ?? `医生切换：${body.overrideMode}`,
    }, body.overrideMode === 'enabled' ? 'adopted' : body.overrideMode === 'disabled' ? 'disabled' : 'suggested', {
      note: body.note ?? null, toggle: { rows: [...bindings.values()] },
    })

    const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf: now, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(context, subject.patientId)
    const updatedOverride = this.#loadOverride(binding)
    const entry = this.#evaluateSinglePack(context, effective, ledger, encounterMap, updatedOverride, now)

    const effects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = [
      {
        kind: prior === undefined ? 'created' : 'updated',
        reference: `PatientPackBinding/${binding.bindingId}`,
        versionId: String(entry.manualOverrideVersion),
      },
    ]

    if (disabled) effects.unshift({ kind: 'updated', reference: `PatientPackBinding/${disabled.bindingId}`, versionId: String(disabled.revision) })
    if (entry.activationStatus === 'active' && entry.currentStageId !== null) {
      this.#recordStageAuditIfChanged(context, subject, binding, entry.currentStageId, ledger)
    }

    return { data: entry, effects }
  }

  reviewStage(context: ActorContext, subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string }, binding: SubjectPackBinding, ledger: ClinicalFactLedger) {
    const effective = this.registry.getEffective(binding.packId, binding.packVersion)
    const entry = this.#evaluateSinglePack(context, effective, ledger, this.#resolveEncounterMap(context, subject.patientId), this.#loadOverride(binding), ledger.trace.evaluatedAsOf)
    if (entry.activationStatus === 'active' && entry.currentStageId !== null) {
      this.#recordStageAuditIfChanged(context, subject, binding, entry.currentStageId, ledger)
    }
    if (entry.activationStatus === 'inapplicable') return 'inapplicable'
    if (evaluatePackExit(effective, ledger, {
      asOf: ledger.trace.evaluatedAsOf, vocabulary: this.#resolvePackVocabulary(effective, context),
      encounterIdByRecordId: this.#resolveEncounterMap(context, subject.patientId),
    }).exited) return 'exit-condition'
    return undefined
  }

  #recordStageAuditIfChanged(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient' },
    binding: SubjectPackBinding,
    currentStageId: string,
    ledger: ClinicalFactLedger,
  ): void {
    const { packId, packVersion, patientId } = binding
    const latestToStageId = this.#evidence.findLatestPackStageAuditToStageId(
      context,
      subject.kind,
      subject.id,
      packId,
    )
    if (latestToStageId !== currentStageId) {
      const stageKey = sha256HexBytes(JSON.stringify([subject.kind, subject.id, patientId, packId, packVersion, ledger.trace.mappingVersion, currentStageId]))
      const factVersion = sha256HexBytes(JSON.stringify(ledger.facts.map(fact => [
        fact.factId, fact.provenance.recordType, fact.provenance.recordId, fact.provenance.recordVersion,
        fact.presence, fact.eligibleForScoringAndRedLine, fact.relation.supersededByFactId,
      ]).sort()))
      this.#evidence.insertPackStageAudit(context, {
        auditId: `stage:${stageKey}:${factVersion}`,
        fromStageId: latestToStageId ?? null,
        packId,
        recordedAt: ledger.trace.evaluatedAsOf,
        recordedByActorId: context.actorId,
        subjectId: subject.id,
        subjectKind: subject.kind,
        toStageId: currentStageId,
      })
    }
  }

  activeRuntimeSummaryForSubject(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    asOf: string,
    precomputedLedger?: ClinicalFactLedger,
    currentBindings = false,
  ): {
    registry: ClinicalEvidenceDiseasePackRegistryPort
    activePacks: EffectiveDiseasePack[]
    activeQuestionnaireItems: DeduplicatedQuestionnaireItem[]
    allowedPackOrderSetIds: string[]
    blockedPackIds: string[]
    allowedPackTopicIds: string[]
    entries: DiseasePackRuntimeEntry[]
    hasStageScopeRestriction: boolean
    primaryPack: PackSourceSummary | undefined
    sourcePacks: PackSourceSummary[]
  } {
    const ledger = precomputedLedger ?? this.#factLedger.buildInternalLedger(context, subject, { asOf, includeSuperseded: false })
    const encounterMap = this.#resolveEncounterMap(context, subject.patientId)
    const activePacks: EffectiveDiseasePack[] = []
    const entries: DiseasePackRuntimeEntry[] = []
    const allowedTopicIds = new Set<string>()
    const allowedOrderSetIds = new Set<string>()
    let hasStageScopeRestriction = false

    const { registry, bindings } = this.#subjectSnapshot(context, subject, currentBindings ? undefined : asOf)
    const packs = registry.listEffective()
    for (const effective of packs) {
      const packId = effective.pack.manifest.id
      const override = this.#loadOverride(bindings.get(packId))
      const entry = this.#evaluateSinglePack(context, effective, ledger, encounterMap, override, asOf, {
        includeDegradation: true,
      })
      entries.push(entry)
      if (entry.activationStatus !== 'active') continue
      activePacks.push(effective)
      const activeStage = entry.currentStageId === null
        ? undefined
        : effective.pack.stages.find(stage => stage.id === entry.currentStageId)
      if (activeStage?.restrictRuntimeScope === true) {
        hasStageScopeRestriction = true
        for (const id of activeStage.topicIds) allowedTopicIds.add(id)
        for (const id of activeStage.orderSetIds) allowedOrderSetIds.add(id)
      } else {
        for (const topic of effective.pack.guidelineTopics ?? []) allowedTopicIds.add(topic.id)
        for (const orderSet of effective.pack.orderSets ?? []) allowedOrderSetIds.add(orderSet.id)
      }
    }

    if (subject.kind === 'outpatient') projectOutpatientSelection(entries)
    const questionnairePacks = packs.filter((_, index) => {
      const entry = entries[index]!
      return entry.activationStatus === 'active' || (entry.bindingStatus === 'suggested' && entry.activationStatus !== 'inapplicable')
    })
    const activeQuestionnaireItems = deduplicateQuestionnaireItems(questionnairePacks)
    const sourcePacks: PackSourceSummary[] = activePacks.map(effective => ({
      packId: effective.pack.manifest.id,
      packVersion: effective.pack.manifest.version,
      titleZh: effective.pack.manifest.titleZh,
    }))
    return {
      registry,
      activePacks,
      activeQuestionnaireItems,
      allowedPackOrderSetIds: [...allowedOrderSetIds],
      blockedPackIds: entries.filter(entry => entry.activationStatus !== 'active'
        && (entry.bindingStatus !== undefined || (entry.activationStatus === 'inapplicable' && entry.matchedTriggerIds.length > 0)))
        .map(entry => entry.packId),
      allowedPackTopicIds: [...allowedTopicIds],
      entries,
      hasStageScopeRestriction,
      primaryPack: sourcePacks[0],
      sourcePacks,
    }
  }

  async evaluateComparisonResults(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    asOf: string,
    entries: readonly DiseasePackRuntimeEntry[],
    ledger: ClinicalFactLedger,
  ): Promise<ReadonlyMap<string, readonly DiseasePackComparisonResult[]>> {
    const byPack = new Map<string, readonly DiseasePackComparisonResult[]>()
    const factsById = new Map(ledger.facts.map(fact => [fact.factId, fact]))
    for (const entry of entries) {
      if (entry.activationStatus !== 'active' && entry.activationReason !== 'trigger-matched') continue
      const effective = this.registry.getEffective(entry.packId, entry.version)
      const comparisons: DiseasePackComparisonResult[] = []
      for (const declaration of effective.pack.manifest.comparisons ?? []) {
        const result = await this.#executePackOperator({ context, patientId: subject.patientId, asOf,
          packId: entry.packId, packVersion: entry.version,
          operatorId: declaration.operatorRef.id, operatorVersion: declaration.operatorRef.version }, ledger)
        if (result.kind !== 'comparison' || result.itemCode !== declaration.itemCode) continue
        const refs = toFactVersionRefs([result.baseline.factId, result.latest.factId], factsById)
        if (refs.length !== 2) continue
        comparisons.push(diseasePackComparisonResultSchema.parse({
          basedOnFactVersions: refs, contentHash: effective.contentHash, declarationId: declaration.id,
          operatorId: declaration.operatorRef.id, operatorVersion: declaration.operatorRef.version,
          packId: entry.packId, packVersion: entry.version, result,
        }))
      }
      if (comparisons.length > 0) byPack.set(entry.packId, comparisons)
    }
    return byPack
  }

  async #evaluateAllPacks(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    asOf: string,
  ): Promise<DiseasePackRuntimeBundle> {
    const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf, includeSuperseded: false })
    const summary = this.activeRuntimeSummaryForSubject(context, subject, asOf, ledger, subject.kind === 'outpatient')
    const comparisons = await this.evaluateComparisonResults(context, subject, asOf, summary.entries, ledger)
    return diseasePackRuntimeBundleSchema.parse({
      activeQuestionnaireItems: summary.activeQuestionnaireItems,
      evaluatedAt: asOf,
      packs: summary.entries.map(entry => ({ ...entry,
        ...(comparisons.has(entry.packId) ? { comparisons: comparisons.get(entry.packId) } : {}),
        degradation: this.registry.getPackDegradation(entry.packId, entry.version),
      })),
      subjectId: subject.id,
      subjectKind: subject.kind,
    })
  }

  #resolveActivation(
    effective: EffectiveDiseasePack,
    ledger: ClinicalFactLedger,
    encounterMap: Readonly<Record<string, string>>,
    override: RuntimeOverride | undefined,
    vocabulary: ConceptVocabulary,
    asOf: string,
  ) {
    const evalOptions = {
      asOf,
      encounterIdByRecordId: encounterMap,
      manualOverride: override?.override_mode ?? null,
      vocabulary,
    }
    const activation = evaluatePackActivation(effective, ledger, evalOptions)
    const suppressAutoActivation = override?.bindingStatus === 'suggested'
      && !(effective.pack.manifest.packType === 'recognition' && override.source === 'clinician-confirm')
    return suppressAutoActivation && activation.active
      ? { ...activation, active: false, activationStatus: 'inactive' as const }
      : activation
  }

  #evaluateSinglePack(
    context: ActorContext,
    effective: EffectiveDiseasePack,
    ledger: ClinicalFactLedger,
    encounterMap: Readonly<Record<string, string>>,
    override: RuntimeOverride | undefined,
    asOf: string,
    options?: { readonly includeDegradation?: boolean | undefined },
  ): DiseasePackRuntimeEntry {
    const vocabulary = this.#resolvePackVocabulary(effective, context)
    const evalOptions = {
      asOf,
      encounterIdByRecordId: encounterMap,
      manualOverride: override?.override_mode ?? null,
      vocabulary,
    }
    const activation = this.#resolveActivation(effective, ledger, encounterMap, override, vocabulary, asOf)
    const bindingStatus = override?.bindingStatus
    const blocked = this.#bindings !== undefined && !activation.active
    const stageEval = blocked ? { currentStageId: null, stages: [] } : evaluatePackStages(effective, ledger, evalOptions)
    const activeStage = stageEval.currentStageId === null
      ? undefined
      : effective.pack.stages.find(stage => stage.id === stageEval.currentStageId)
    const visibleReadinessTasks = blocked ? [] : activeStage?.restrictRuntimeScope === true
      ? effective.pack.readinessTasks.filter(task => activeStage.taskIds.includes(task.taskId))
      : effective.pack.readinessTasks
    const readinessTasks = visibleReadinessTasks.map(task => (
      evaluateTaskReadiness(effective, task.taskId, ledger, { asOf, vocabulary })
    ))
    const factsById = new Map(ledger.facts.map(fact => [fact.factId, fact]))
    const withFactRefs = (condition: PackMatchedCondition): DiseasePackMatchedCondition => {
      const matchedFacts = condition.matchedFactIds
        .map(id => factsById.get(id))
        .filter((fact): fact is ClinicalFact => fact !== undefined)
      const factSummaryZh = formatClinicalFactSummaryZh(matchedFacts)
      return {
        basedOnFactVersions: toFactVersionRefs(condition.matchedFactIds, factsById).slice(0, 16),
        descriptionZh: condition.descriptionZh,
        ...(factSummaryZh === undefined ? {} : { factSummaryZh }),
        id: condition.id,
      }
    }

    const manual = override?.source === 'clinician-confirm' || override?.source === 'legacy-subject'
    const manualOverrideNote = manual ? override.note?.trim() : undefined
    const degradation = options?.includeDegradation === true
      ? this.registry.getPackDegradation(effective.pack.manifest.id, effective.pack.manifest.version)
      : undefined
    return diseasePackRuntimeEntrySchema.parse({
      activationReason: !manual && activation.activationReason === 'manual-enabled' ? 'automatic-adoption' : activation.activationReason,
      activationStatus: activation.activationStatus,
      ...(override === undefined ? {} : { bindingStatus, bindingSource: override.source, ...(override.review && { reviewReason: override.review.reason }) }),
      allowedTools: blocked ? [] : [...effective.effectiveAllowedTools],
      currentStageId: stageEval.currentStageId,
      ...(degradation === undefined ? {} : { degradation }),
      forbiddenActions: [...effective.effectiveForbiddenActions],
      localizations: effective.localizations,
      manualOverride: manual ? override.override_mode : null,
      ...(manualOverrideNote ? { manualOverrideNote } : {}),
      manualOverrideVersion: override?.version ?? 0,
      matchedInapplicableIds: activation.matchedInapplicableIds,
      matchedInapplicables: activation.matchedInapplicables.map(withFactRefs),
      matchedTriggerIds: activation.matchedTriggerIds,
      matchedTriggers: activation.matchedTriggers.map(withFactRefs),
      packId: effective.pack.manifest.id,
      packType: effective.pack.manifest.packType,
      readinessTasks,
      recognitionCard: effective.pack.recognitionCard ?? null,
      specialty: effective.pack.manifest.specialty,
      stages: stageEval.stages,
      status: resolveEffectivePackStatus(effective),
      titleEn: effective.pack.manifest.titleEn,
      titleZh: effective.pack.manifest.titleZh,
      version: effective.pack.manifest.version,
    })
  }

  #loadOverride(binding: SubjectPackBinding | undefined): RuntimeOverride | undefined {
    if (!binding) return undefined
    const evidence = binding.evidence[0]!
    return {
      override_mode: binding.status === 'adopted' ? 'enabled' : binding.status === 'disabled' ? 'disabled' : null,
      bindingStatus: binding.status, version: binding.revision, source: binding.sourceKind, review: binding.review,
      note: binding.status === 'suggested' ? null : 'note' in evidence && evidence.note !== undefined ? evidence.note : evidence.reason.slice(0, 500),
    }
  }

  #findLatestAuditId(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    operation: string,
  ): string {
    const auditId = this.#readPort !== undefined
      ? this.#readPort.findLatestAuditIdByOperation(context, operation)
      : this.#auditQuery.list(context).filter(entry => entry.operation === operation).at(-1)?.auditId
    if (auditId === undefined) {
      throw new Error(`Expected audit_log entry for operation ${operation}`)
    }
    return auditId
  }

  #findOutpatientCasePatientId(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined {
    return this.#outpatientSubjectResolver?.resolveOutpatientSubject(context, caseId)?.patientId
      ?? this.#readPort?.findOutpatientCasePatientId(context, caseId)
  }

  #findInpatientAdmissionPatientId(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): string | undefined {
    return this.#inpatientSubjectResolver?.resolveInpatientSubject(context, admissionId)?.patientId
      ?? this.#readPort?.findInpatientAdmissionPatientId(context, admissionId)
  }

  readOutpatientPatientId(context: ActorContext, caseId: string): string {
    return this.#readOutpatientCaseRow(context, caseId).patient_id
  }

  resolvePatientEncounterMap(context: ActorContext, patientId: string): Record<string, string> {
    return this.#resolveEncounterMap(context, patientId)
  }

  #readOutpatientCaseRow(context: ActorContext, caseId: string) {
    const patientId = this.#findOutpatientCasePatientId(context, caseId)
    if (patientId === undefined) {
      throw new DiseasePackRuntimeError('OUTPATIENT_CASE_NOT_FOUND', `Outpatient case ${caseId} was not found`, 404)
    }
    return { patient_id: patientId }
  }

  #resolveEncounterMap(context: ActorContext, patientId: string): Record<string, string> {
    return this.#commands.memoizePreviewRead(this,
      JSON.stringify(['encounters', context.workspaceId, context.epoch, patientId]),
      () => this.#readEncounterMap(context, patientId))
  }

  #readEncounterMap(context: ActorContext, patientId: string): Record<string, string> {
    const map: Record<string, string> = {}
    for (const resourceType of ['Observation', 'DiagnosticReport', 'Condition', 'MedicationRequest', 'Procedure'] as const) {
      let cursor: string | undefined
      const seenCursors = new Set<string>()
      for (;;) {
        const params = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
        if (cursor) params.set('_cursor', cursor)
        const bundle = this.#fhir.search(context, resourceType, params)
        for (const raw of bundle.resources) {
          const parsed = fhirEncounterRefResourceSchema.safeParse(raw)
          if (!parsed.success) continue
          const ref = parsed.data.encounter?.reference
          if (!ref || !ref.startsWith('Encounter/')) continue
          const encId = ref.slice('Encounter/'.length)
          map[parsed.data.id] = encId
          map[`${parsed.data.resourceType}/${parsed.data.id}`] = encId
        }
        if (!bundle.nextCursor || bundle.nextCursor === cursor || seenCursors.has(bundle.nextCursor)) break
        seenCursors.add(bundle.nextCursor)
        cursor = bundle.nextCursor
      }
    }
    const dischargeRows = this.#inpatientSubjectResolver?.listPatientInpatientDischarges(context, patientId)
      ?? this.#readPort?.listPatientInpatientDischarges(context, patientId)
      ?? []
    for (const row of dischargeRows) {
      map[row.event_id] = `Admission/${row.admission_id}`
      map[`DischargeEvent/${row.event_id}`] = `Admission/${row.admission_id}`
    }
    const outpatientRows = this.#outpatientSubjectResolver?.listPatientOutpatientEncounters(context, patientId)
      ?? this.#readPort?.listPatientOutpatientEncounters(context, patientId)
      ?? []
    for (const row of outpatientRows) {
      map[`outpatient-encounter-context:${row.case_id}`] = `Encounter/${row.encounter_id}`
      map[`EncounterContext/outpatient-encounter-context:${row.case_id}`] = `Encounter/${row.encounter_id}`
    }
    return map
  }
}
