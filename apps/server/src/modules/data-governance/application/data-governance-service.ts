import { dirname } from 'node:path'
import {
  safeSingleSegmentIdSchema,
  type PackKind,
} from '@clinmesh/contracts/data-foundation'
import {
  policyEvaluationRequestSchema,
  workspacePolicyResponseSchema,
  type PolicyEnforcementMode,
  type PolicyEvaluationAssetDescriptor,
  type PolicyEvaluationRequest,
  type PolicyEvaluationResult,
  type WorkspacePolicyConfig,
  type WorkspacePolicyResponse,
} from '@clinmesh/contracts/data-policy'
import {
  dataSourceConfigSchema,
  dataSourceSyncRequestSchema,
  datasetProfileReportSchema,
  profileAssetRequestSchema,
  upsertDataSourceRequestSchema,
  type DataSourceConfig,
  type DataSourceSyncRequest,
  type DataSourceSyncResult,
  type DatasetProfileReport,
  type DeleteDataSourceResponse,
  type ProfileAssetRequest,
  type UpsertDataSourceRequest,
} from '@clinmesh/contracts/data-sources'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
} from '@clinmesh/data-foundation/policy-evaluator'
import { z } from 'zod'
import {
  ModuleGraphError,
  diffAssemblyChanges,
  validateAndSortModules,
  validateToggleOff,
  type ActivatedPacks,
  type BootRollbackRecord,
  type ClinMeshModuleId,
  type ModuleDefinition,
  type RuntimeAssemblyProfile,
} from '../../../kernel/index.ts'
import type { HospitalCatalogPort } from '../../hospital-catalog/ports.ts'
import {
  CANONICAL_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
  DataGovernanceError,
  assertScopeMutable,
  type AssemblyProfileUpdateRequest,
  type CatalogAssetsQuery,
  type DataSourceListQuery,
  type PackActivateRequest,
  type PackExportRequest,
  type PackImportRequest,
  type PackListQuery,
  type PackRollbackRequest,
  type PackSwitchRequest,
  type PackVerifyRequest,
  type RemotePullRequest,
  type RemotePushRequest,
  type RemoteUpsertRequest,
} from '../domain/schemas.ts'
import {
  DataFoundationAdapter,
  DataProfilerError,
  DataSourceConnectorError,
  RemoteVisibilityViolationError,
  dataSourceCredentialKey,
  redactCredential,
  type DataFoundationAdapterOptions,
} from '../infra/data-foundation-adapter.ts'
import type {
  ActiveBootStateSyncInput,
  AssemblyModuleStatusView,
  AssemblyProfileUpdateResult,
  AssemblyProfileView,
  AssemblyRestartResult,
  AssetInspectionView,
  AssetSchemaView,
  DataGovernancePort,
  PackListView,
  RedactedRemoteView,
  RemoteTestResult,
  SupervisedRestartHandler,
  WorkspacePolicyQueryOptions,
} from '../ports.ts'

const CANONICAL_MODULE_DEFINITIONS: readonly ModuleDefinition[] = CANONICAL_MODULE_CATALOG.map(entry => ({
  id: entry.id,
  layer: entry.layer,
  tier: entry.tier,
  dependsOn: entry.dependsOn,
  register() {
    // Structural metadata used by assembly topology validation.
  },
}))

const DEFAULT_WORKSPACE_SCOPE = 'workspace:workspace-demo'

function workspaceIdFromScope(scope: string): string {
  if (scope.startsWith('workspace:')) {
    return scope.slice('workspace:'.length)
  }
  return 'workspace-demo'
}

function sanitizeSourceFetchError(error: DataSourceConnectorError): string {
  const httpStatusMatch = /failed with HTTP (\d{3})\b/.exec(error.message)
  if (httpStatusMatch !== null) {
    return `Remote data source returned HTTP ${httpStatusMatch[1]}`
  }
  if (/timed out|timeout|aborted/i.test(error.message)) {
    return 'Remote data source request timed out'
  }
  return 'Failed to fetch payload from remote data source'
}

function mapKnownAdapterError(error: unknown): DataGovernanceError | undefined {
  if (error instanceof DataGovernanceError) return error
  if (error instanceof z.ZodError) {
    return new DataGovernanceError(
      'INVALID_INPUT',
      error.issues[0]?.message ?? 'The request input failed schema validation',
      400,
    )
  }
  if (error instanceof RemoteVisibilityViolationError) {
    return new DataGovernanceError(error.code, error.message, 403, {
      assetId: error.assetId,
      remoteId: error.remoteId,
      reasons: [...error.reasons],
    })
  }
  if (error instanceof DataSourceConnectorError) {
    if (error.code === 'SOURCE_NOT_FOUND' || error.code === 'SOURCE_FILE_NOT_FOUND') {
      return new DataGovernanceError(error.code, error.message, 404)
    }
    if (error.code === 'SOURCE_CONFIG_INVALID' || error.code === 'SOURCE_MAX_SIZE_EXCEEDED') {
      return new DataGovernanceError(error.code, error.message, 400)
    }
    if (error.code === 'SOURCE_SHA256_MISMATCH') {
      return new DataGovernanceError(error.code, error.message, 409)
    }
    if (error.code === 'SOURCE_FETCH_FAILED') {
      return new DataGovernanceError(error.code, sanitizeSourceFetchError(error), 502)
    }
    return new DataGovernanceError(
      error.code,
      error.message,
      403,
      error.policyResult === undefined
        ? undefined
        : {
            reasonCode: error.policyResult.reasonCode,
            decision: error.policyResult.decision,
            permanentGuardTriggered: error.policyResult.permanentGuardTriggered,
          },
    )
  }
  if (error instanceof DataProfilerError) {
    if (error.code === 'PROFILE_FILE_NOT_FOUND') {
      return new DataGovernanceError(error.code, 'Dataset file was not found', 404)
    }
    if (error.code === 'PROFILE_PATH_ESCAPE') {
      return new DataGovernanceError(error.code, 'Dataset file path is not allowed', 403)
    }
    if (error.code === 'PROFILE_UNSUPPORTED_FORMAT') {
      return new DataGovernanceError(error.code, error.message, 400)
    }
    return new DataGovernanceError(error.code, 'Dataset profiling failed', 500)
  }
  if (error instanceof ModuleGraphError) {
    return new DataGovernanceError(error.code, error.message, 409, {
      ...(error.moduleId === undefined ? {} : { moduleId: error.moduleId }),
      ...(error.missingDependencies === undefined ? {} : { missingDependencies: [...error.missingDependencies] }),
      ...(error.cycle === undefined ? {} : { cycle: [...error.cycle] }),
    })
  }
  if (error instanceof Error) {
    const message = error.message
    const colonIndex = message.indexOf(':')
    if (colonIndex > 0) {
      const prefix = message.slice(0, colonIndex)
      if (
        prefix === 'INVALID_PATH'
        || prefix === 'PACK_SYMLINK_FORBIDDEN'
        || prefix === 'PATH_TRAVERSAL_BLOCKED'
        || prefix === 'HOSPITAL_PACK_UNSAFE_SUBFILE'
        || prefix === 'MISSING_REMOTE_CREDENTIALS'
        || prefix === 'INVALID_REMOTE_CREDENTIAL'
      ) {
        return new DataGovernanceError(prefix, message, 400)
      }
      if (prefix === 'REMOTE_NOT_FOUND' || prefix === 'HOSPITAL_PACK_NOT_FOUND') {
        return new DataGovernanceError(prefix, message, 404)
      }
      if (
        prefix === 'NO_ACTIVE_PACK'
        || prefix === 'NO_PREVIOUS_VERSION'
        || prefix === 'SELF_ROLLBACK_FORBIDDEN'
        || prefix === 'PACK_ACTIVATION_REJECTED'
        || prefix === 'PACK_SWITCH_REJECTED'
        || prefix === 'PACK_ROLLBACK_REJECTED'
        || prefix === 'PACK_KIND_MISMATCH'
        || prefix === 'PACK_TAMPER_DETECTED'
        || prefix === 'PACK_IDENTITY_MISMATCH'
        || prefix === 'PACK_IMMUTABLE_VERSION_CONFLICT'
        || prefix === 'HOSPITAL_PACK_IDENTITY_MISMATCH'
      ) {
        return new DataGovernanceError(prefix, message, 409)
      }
    }
  }
  return undefined
}

function rethrowMappedAdapterError(error: unknown): never {
  const mapped = mapKnownAdapterError(error)
  if (mapped !== undefined) throw mapped
  throw error
}

function sanitizeRemoteTestError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message
    if (message.startsWith('INVALID_PATH:')) {
      return 'Local remote rootDir is outside allowed directories or targets a protected path'
    }
    if (message.startsWith('MISSING_REMOTE_CREDENTIALS:') || message.startsWith('INVALID_REMOTE_CREDENTIAL:')) {
      return 'Missing or invalid remote credentials'
    }
    if (message.startsWith('REMOTE_VISIBILITY_VIOLATION:')) {
      return 'Remote visibility policy rejected operation'
    }
    if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
      const code = (error as { code: string }).code
      if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
        return 'Remote storage location is unavailable or inaccessible'
      }
    }
  }
  return 'Remote connectivity test failed'
}

function parsePackReference(
  ref: string,
  slot: string,
): { readonly packId: string; readonly version: string } {
  const atIndex = ref.indexOf('@')
  if (atIndex <= 0 || atIndex === ref.length - 1 || ref.indexOf('@', atIndex + 1) !== -1) {
    throw new DataGovernanceError(
      'INVALID_PACK_REFERENCE',
      `Assembly pack reference for "${slot}" must have format "<packId>@<version>"`,
      400,
    )
  }
  const packId = safeSingleSegmentIdSchema.safeParse(ref.slice(0, atIndex))
  const version = safeSingleSegmentIdSchema.safeParse(ref.slice(atIndex + 1))
  if (!packId.success || !version.success) {
    throw new DataGovernanceError(
      'INVALID_PACK_REFERENCE',
      `Assembly pack reference "${ref}" for "${slot}" contains invalid identifier segments`,
      400,
    )
  }
  return { packId: packId.data, version: version.data }
}

function updateActivatedPackSlot(
  current: ActivatedPacks,
  packKind: PackKind,
  packId: string,
  version: string,
): ActivatedPacks {
  const ref = `${packId}@${version}`
  switch (packKind) {
    case 'environment-bundle':
      return { ...current, environmentBundle: ref }
    case 'hospital-config-pack':
      return { ...current, hospitalConfig: ref }
    case 'reference-package':
      return { ...current, reference: ref }
    case 'knowledge-package':
      return { ...current, knowledge: ref }
    case 'case-pack': {
      const existing = (current.casePacks ?? []).filter(entry => !entry.startsWith(`${packId}@`))
      return { ...current, casePacks: [...existing, ref].toSorted() }
    }
    case 'dataset-package': {
      const existing = (current.datasetPackages ?? []).filter(entry => !entry.startsWith(`${packId}@`))
      return { ...current, datasetPackages: [...existing, ref].toSorted() }
    }
    case 'app-package': {
      const existing = (current.appPackages ?? []).filter(entry => !entry.startsWith(`${packId}@`))
      return { ...current, appPackages: [...existing, ref].toSorted() }
    }
    case 'patient-record-snapshot':
    case 'collaboration-trajectory':
    case 'model-asset':
    case 'research-bundle':
      // Cross-Epoch catalog assets are not bound to Epoch-scoped RuntimeAssemblyProfile slots.
      return current
  }
}

export interface DataGovernanceServiceOptions extends DataFoundationAdapterOptions {
  readonly hospitalCatalog: HospitalCatalogPort
  readonly bootedModuleHostModules?: readonly ClinMeshModuleId[]
  readonly initialEnabledModules?: readonly ClinMeshModuleId[]
  readonly onSupervisedRestart?: SupervisedRestartHandler
}

export class DataGovernanceService implements DataGovernancePort {
  readonly #adapter: DataFoundationAdapter
  readonly #hospitalCatalog: HospitalCatalogPort
  #bootedModuleHostModules: readonly ClinMeshModuleId[]
  #safeMode = false
  #safeModeReason: string | undefined
  #failedModules: readonly ClinMeshModuleId[] = []
  #bootRollback: BootRollbackRecord | undefined
  readonly #onSupervisedRestart: SupervisedRestartHandler | undefined
  readonly #now: () => Date
  #activeBootProfile: RuntimeAssemblyProfile

  constructor(options: DataGovernanceServiceOptions) {
    this.#adapter = new DataFoundationAdapter(options)
    try {
      this.#hospitalCatalog = options.hospitalCatalog
      this.#bootedModuleHostModules = [...(options.bootedModuleHostModules ?? ['identity', 'hospital-catalog', 'data-governance'])]
      this.#onSupervisedRestart = options.onSupervisedRestart
      this.#now = options.now ?? (() => new Date())

      // Wire DataCatalogStore and installed pack payload resolution into HospitalCatalogPort.
      this.#hospitalCatalog.attachCatalogStore(this.#adapter.catalog)
      this.#hospitalCatalog.registerPackPayloadResolver((packId, version) => (
        this.#adapter.resolveInstalledPayloadDir(packId, version)
      ))

      // Initialize or read RuntimeAssemblyProfile snapshot at boot.
      const activePack = this.#hospitalCatalog.getActivePack()
      const existingProfile = this.#adapter.assemblyStore.read()
      if (existingProfile !== undefined) {
        this.#activeBootProfile = existingProfile
      } else {
        const nowIso = this.#now().toISOString()
        const seedModules = [...(options.initialEnabledModules ?? DEFAULT_ENABLED_MODULE_IDS)]
        const initialProfile: RuntimeAssemblyProfile = {
          schemaVersion: 1,
          enabledModules: seedModules,
          activatedPacks: {
            hospitalConfig: `${activePack.packId}@${activePack.version}`,
          },
          lastKnownGood: {
            enabledModules: seedModules,
            verifiedAt: nowIso,
          },
          updatedAt: nowIso,
        }
        this.#activeBootProfile = this.#adapter.assemblyStore.write(initialProfile)
      }
    } catch (error) {
      this.#adapter.close()
      throw error
    }
  }

  getBootProfile(): RuntimeAssemblyProfile {
    return this.#activeBootProfile
  }

  get assemblyStore() {
    return this.#adapter.assemblyStore
  }

  syncActiveBootState(state: ActiveBootStateSyncInput): void {
    this.#activeBootProfile = state.activeProfile
    this.#bootedModuleHostModules = [...state.bootedModules]
    this.#safeMode = state.safeMode
    this.#bootRollback = state.lastBootRollback
    this.#safeModeReason = state.safeModeReason ?? state.lastBootRollback?.reason
    this.#failedModules = state.failedModules !== undefined
      ? [...state.failedModules]
      : (state.lastBootRollback === undefined ? [] : [state.lastBootRollback.failedModuleId])
  }

  setBootedModuleHostModules(modules: readonly ClinMeshModuleId[]): void {
    this.#bootedModuleHostModules = [...modules]
  }

  setBootSafeModeState(safeMode: boolean, lastBootRollback?: BootRollbackRecord): void {
    this.#safeMode = safeMode
    this.#bootRollback = lastBootRollback
    this.#safeModeReason = lastBootRollback?.reason
    this.#failedModules = lastBootRollback === undefined ? [] : [lastBootRollback.failedModuleId]
  }

  get catalog() {
    return this.#adapter.catalog
  }

  get blobStore() {
    return this.#adapter.blobStore
  }

  get packManager() {
    return this.#adapter.packManager
  }

  get dataDir() {
    return this.#adapter.dataDir
  }

  get runtimeDataDir() {
    return this.#adapter.runtimeDataDir
  }

  syncCatalog() {
    const result = this.#adapter.syncWorkspaceCatalog()
    // Ensure default workspace has active pack bindings for bundled baseline layers if none recorded yet.
    const activeHospital = this.#adapter.catalog.listActivePacks({
      scope: DEFAULT_WORKSPACE_SCOPE,
      packKind: 'hospital-config-pack',
    })
    if (activeHospital.length === 0) {
      const activePack = this.#hospitalCatalog.getActivePack('workspace-demo')
      this.#adapter.catalog.activatePack({
        scope: DEFAULT_WORKSPACE_SCOPE,
        packKind: 'hospital-config-pack',
        packId: activePack.packId,
        version: activePack.version,
        activatedBy: 'system-boot',
        notes: 'Initial workspace hospital configuration pack binding',
      })
    }

    const defaultLayerSeeds = [
      {
        packKind: 'reference-package',
        preferredAssetId: 'clinmesh-cn-health',
        notes: 'Initial workspace reference data package binding',
      },
      {
        packKind: 'knowledge-package',
        preferredAssetId: 'clinmesh-guidelines',
        notes: 'Initial workspace clinical knowledge package binding',
      },
      {
        packKind: 'case-pack',
        preferredAssetId: 'clinmesh-authored-cases',
        notes: 'Initial workspace authored case pack binding',
      },
    ] as const

    for (const seed of defaultLayerSeeds) {
      const existing = this.#adapter.catalog.listActivePacks({
        scope: DEFAULT_WORKSPACE_SCOPE,
        packKind: seed.packKind,
      })
      if (existing.length > 0) continue
      const candidates = this.#adapter.catalog.listAssets({ packKind: seed.packKind })
      const chosen = candidates.find(item => item.assetId === seed.preferredAssetId) ?? candidates[0]
      if (chosen === undefined) continue
      this.#adapter.catalog.activatePack({
        scope: DEFAULT_WORKSPACE_SCOPE,
        packKind: seed.packKind,
        packId: chosen.assetId,
        version: chosen.version,
        activatedBy: 'system-boot',
        notes: seed.notes,
      })
    }

    return result
  }

  listAssets(filter?: CatalogAssetsQuery) {
    if (filter === undefined) return this.#adapter.catalog.listAssets()
    return this.#adapter.catalog.listAssets({
      ...(filter.category === undefined ? {} : { category: filter.category }),
      ...(filter.classification === undefined ? {} : { classification: filter.classification }),
      ...(filter.packKind === undefined ? {} : { packKind: filter.packKind }),
      ...(filter.query === undefined ? {} : { query: filter.query }),
    })
  }

  inspectAsset(assetId: string, version?: string): AssetInspectionView {
    const asset = this.#adapter.catalog.getAsset(assetId, version)
    if (asset === undefined) {
      throw new DataGovernanceError(
        'CATALOG_ASSET_NOT_FOUND',
        `Catalog asset "${assetId}"${version === undefined ? '' : `@${version}`} was not found`,
        404,
      )
    }
    const contracts = this.#adapter.catalog.listContracts({ assetId: asset.assetId })
    const upstreamLineage = this.#adapter.catalog.getUpstreamLineage(asset.assetId)
    const downstreamLineage = this.#adapter.catalog.getDownstreamLineage(asset.assetId)
    const validationRuns = this.#adapter.catalog.listValidationRuns({
      assetId: asset.assetId,
      assetVersion: asset.version,
    })
    const activeScopes = this.#adapter.catalog
      .listActivePacks()
      .filter(record => record.packId === asset.assetId && record.version === asset.version)

    return {
      asset,
      contracts,
      upstreamLineage,
      downstreamLineage,
      validationRuns,
      activeScopes,
    }
  }

  getAssetSchema(assetId: string, version?: string): AssetSchemaView {
    const asset = this.#adapter.catalog.getAsset(assetId, version)
    if (asset === undefined) {
      throw new DataGovernanceError(
        'CATALOG_ASSET_NOT_FOUND',
        `Catalog asset "${assetId}"${version === undefined ? '' : `@${version}`} was not found`,
        404,
      )
    }
    const contracts = this.#adapter.catalog.listContracts({ assetId: asset.assetId })
    return {
      assetId: asset.assetId,
      version: asset.version,
      schemaVersion: asset.manifest.schemaVersion,
      category: asset.manifest.category,
      packKind: asset.manifest.packKind,
      classification: asset.manifest.classification,
      storageFormat: asset.manifest.storage.format,
      contractSchemaId: asset.manifest.contractRef ?? asset.manifest.storage.format,
      ...(asset.manifest.contractRef === undefined ? {} : { contractRef: asset.manifest.contractRef }),
      columns: contracts.flatMap(record => record.contract.fields),
      contracts: contracts.map(record => ({
        contractId: record.contractId,
        version: record.version,
        title: record.contract.title,
        fields: record.contract.fields,
        qualityRules: record.contract.qualityRules,
      })),
    }
  }

  async listPacks(filter?: PackListQuery): Promise<PackListView> {
    const installedAll = await this.#adapter.packManager.listInstalledPacks()
    const installed = filter?.packKind === undefined
      ? installedAll
      : installedAll.filter(entry => entry.packKind === filter.packKind)
    const active = this.#adapter.catalog.listActivePacks({
      ...(filter?.scope === undefined ? {} : { scope: filter.scope }),
      ...(filter?.packKind === undefined ? {} : { packKind: filter.packKind }),
    })
    const activePack = this.#hospitalCatalog.getActivePack()
    const workspaceDeclarative = filter?.packKind === undefined || filter.packKind === 'hospital-config-pack'
      ? [{
          packId: activePack.packId,
          version: activePack.version,
          packKind: 'hospital-config-pack' as const,
          contentHash: activePack.contentHash,
        }]
      : []

    return {
      installed,
      active,
      workspaceDeclarative,
    }
  }

  async verifyPack(input: PackVerifyRequest) {
    const installedBundle = this.#adapter.resolveInstalledBundleDir(input.packId, input.version)
    if (installedBundle !== undefined) {
      const verifyOptions = input.verifyMediaBlobs === undefined
        ? undefined
        : { verifyMediaBlobs: input.verifyMediaBlobs }
      return this.#adapter.packManager.verifyInstalledPack(input.packId, input.version, verifyOptions)
    }

    // Fallback: verify compiled declarative hospital pack.
    const compiled = this.#hospitalCatalog.getCompiledPack(input.packId, input.version)
    if (compiled !== undefined) {
      return {
        packId: compiled.packId,
        version: compiled.version,
        valid: true,
        verifiedPayloadFiles: 1
          + (compiled.catalog.medicationPackageInsertsFile !== undefined ? 1 : 0)
          + (compiled.catalog.inpatientSurgery.cardiovascularMaterialsFile !== undefined ? 1 : 0),
        verifiedMediaBlobs: 0,
        errors: [],
      }
    }

    return {
      packId: input.packId,
      version: input.version,
      valid: false,
      verifiedPayloadFiles: 0,
      verifiedMediaBlobs: 0,
      errors: [`Pack ${input.packId}@${input.version} is neither installed nor registered as a declarative hospital pack`],
    }
  }

  async exportPack(input: PackExportRequest) {
    try {
      // Fail-closed writable export target check immediately before pack lookup or filesystem writes.
      this.#adapter.assertWritableExportDir(input.outputDir)

      const installedBundle = this.#adapter.resolveInstalledBundleDir(input.packId, input.version)
      if (installedBundle !== undefined) {
        const containedOutputDir = this.#adapter.assertWritableExportDir(input.outputDir, [
          installedBundle,
          dirname(installedBundle),
        ])
        return await this.#adapter.packManager.exportInstalledPackToDir(
          input.packId,
          input.version,
          containedOutputDir,
        )
      }

      const assetRecord = this.#adapter.catalog.getAsset(input.packId, input.version)
      if (assetRecord !== undefined && assetRecord.manifest.packKind === 'hospital-config-pack') {
        const sourceDir = this.#adapter.resolveHospitalPackSourceDir(
          input.packId,
          input.version,
          assetRecord.manifest.storage.uri,
        )
        if (sourceDir !== undefined) {
          const containedOutputDir = this.#adapter.assertWritableExportDir(input.outputDir, [sourceDir])
          const exported = await this.#adapter.exportSourceDirAsBundle({
            sourceDir,
            outputDir: containedOutputDir,
            packId: input.packId,
            version: input.version,
            assetManifest: assetRecord.manifest,
          })
          return {
            packId: exported.manifest.packId,
            version: exported.manifest.version,
            packKind: exported.manifest.packKind,
            outputDir: exported.bundleDir,
            manifestSha256: exported.manifestSha256,
            verifiedFileCount: exported.manifest.payloadFiles.length,
          }
        }
      }

      throw new DataGovernanceError(
        'PACK_NOT_FOUND',
        `Pack ${input.packId}@${input.version} was not found locally for exporting`,
        404,
      )
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async importPack(input: PackImportRequest) {
    try {
      const containedBundleDir = this.#adapter.assertContainedPath(input.bundleDir, 'bundleDir')
      const installed = await this.#adapter.packManager.installFromBundleDir(containedBundleDir)
      if (installed.packKind === 'hospital-config-pack') {
        this.#hospitalCatalog.getCompiledPack(installed.packId, installed.version)
      }
      return installed
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async resolveVerifiedInstalledPack(packId: string, version: string) {
    try {
      const report = await this.#adapter.packManager.inspectPack(packId, version)
      if (report === undefined || !report.installed || report.manifest === undefined || report.installDir === undefined) {
        throw new DataGovernanceError(
          'PACK_NOT_FOUND',
          `Installed pack ${packId}@${version} was not found locally`,
          404,
        )
      }
      if (report.verification === undefined || !report.verification.valid) {
        throw new DataGovernanceError(
          'PACK_TAMPER_DETECTED',
          `Installed pack ${packId}@${version} failed integrity verification: ${report.verification?.errors.join('; ') ?? 'unknown error'}`,
          409,
        )
      }
      const bundleDir = this.#adapter.resolveInstalledBundleDir(packId, version)
      const payloadDir = this.#adapter.resolveInstalledPayloadDir(packId, version)
      if (bundleDir === undefined || payloadDir === undefined) {
        throw new DataGovernanceError(
          'PACK_NOT_FOUND',
          `Installed pack directories missing for ${packId}@${version}`,
          404,
        )
      }
      return {
        packId: report.manifest.packId,
        version: report.manifest.version,
        packKind: report.manifest.packKind,
        installDir: report.installDir,
        bundleDir,
        payloadDir,
        manifest: report.manifest,
      }
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async #applyPackLifecycleAction(
    mode: 'activate' | 'switch',
    actorId: string,
    input: PackActivateRequest | PackSwitchRequest,
  ): Promise<{
    readonly activated: Awaited<ReturnType<DataGovernancePort['switchPack']>>['activated']
    readonly supersededPacks: Awaited<ReturnType<DataGovernancePort['switchPack']>>['supersededPacks']
  }> {
    assertScopeMutable(input.scope)
    try {
      const validatedPackDir = input.packDir === undefined
        ? undefined
        : this.#adapter.assertContainedPath(input.packDir, 'packDir')

      const installedBundle = this.#adapter.resolveInstalledBundleDir(input.packId, input.version)

      // 1. Pre-validate async pack integrity / existence BEFORE mutating SQLite or runtime-assembly.json.
      if (installedBundle !== undefined) {
        await this.#adapter.packManager.verifyPackForLifecycle(
          input.packId,
          input.version,
          input.packKind,
          mode,
        )
      } else if (input.packKind === 'hospital-config-pack') {
        if (validatedPackDir === undefined) {
          const compiled = this.#hospitalCatalog.getCompiledPack(input.packId, input.version)
          if (compiled === undefined) {
            throw new DataGovernanceError(
              'HOSPITAL_PACK_NOT_FOUND',
              `Hospital configuration pack ${input.packId}@${input.version} is not installed or registered`,
              404,
            )
          }
        }
      } else {
        await this.#adapter.packManager.verifyPackForLifecycle(
          input.packId,
          input.version,
          input.packKind,
          mode,
        )
      }

      // 2. Execute catalog activation/switch AND runtime-assembly.json sync atomically.
      const workspaceId = workspaceIdFromScope(input.scope)
      const previousWorkspaceOverride = this.#hospitalCatalog.snapshotWorkspaceOverride?.(workspaceId)

      return this.#runAtomicCatalogAndAssemblyUpdate(
        (writeProfile) => {
          let activated: Awaited<ReturnType<DataGovernancePort['switchPack']>>['activated']
          let supersededPacks: Awaited<ReturnType<DataGovernancePort['switchPack']>>['supersededPacks'] = []

          if (installedBundle !== undefined) {
            if (mode === 'activate') {
              activated = this.#adapter.catalog.activatePack({
                scope: input.scope,
                packKind: input.packKind,
                packId: input.packId,
                version: input.version,
                activatedBy: actorId,
                ...(input.notes === undefined ? {} : { notes: input.notes }),
              })
            } else {
              const switched = this.#adapter.catalog.switchPack({
                scope: input.scope,
                packKind: input.packKind,
                packId: input.packId,
                version: input.version,
                activatedBy: actorId,
                ...(input.notes === undefined ? {} : { notes: input.notes }),
              })
              activated = switched.activated
              supersededPacks = switched.supersededPacks
            }
            if (input.packKind === 'hospital-config-pack') {
              this.#hospitalCatalog.getCompiledPack(input.packId, input.version)
            }
          } else if (input.packKind === 'hospital-config-pack') {
            if (validatedPackDir !== undefined) {
              const previousActive = this.#adapter.catalog.listActivePacks({
                scope: input.scope,
                packKind: input.packKind,
              })
              this.#hospitalCatalog.switchWorkspacePack({
                workspaceId,
                scope: input.scope,
                packId: input.packId,
                version: input.version,
                packDir: validatedPackDir,
                activatedBy: actorId,
                ...(input.notes === undefined ? {} : { notes: input.notes }),
              })
              const active = this.#adapter.catalog.getActivePack(input.scope, input.packKind, input.packId)
              if (active === undefined) {
                throw new DataGovernanceError(
                  'HOSPITAL_PACK_NOT_FOUND',
                  `Hospital configuration pack ${input.packId}@${input.version} could not be activated`,
                  404,
                )
              }
              activated = active
              supersededPacks = previousActive.map(item => ({ ...item, status: 'superseded' as const }))
            } else {
              const compiled = this.#hospitalCatalog.getCompiledPack(input.packId, input.version)!
              if (mode === 'activate') {
                activated = this.#adapter.catalog.activatePack({
                  scope: input.scope,
                  packKind: input.packKind,
                  packId: compiled.packId,
                  version: compiled.version,
                  activatedBy: actorId,
                  ...(input.notes === undefined ? {} : { notes: input.notes }),
                })
              } else {
                const switched = this.#adapter.catalog.switchPack({
                  scope: input.scope,
                  packKind: input.packKind,
                  packId: compiled.packId,
                  version: compiled.version,
                  activatedBy: actorId,
                  ...(input.notes === undefined ? {} : { notes: input.notes }),
                })
                activated = switched.activated
                supersededPacks = switched.supersededPacks
              }
            }
          } else if (mode === 'activate') {
            activated = this.#adapter.catalog.activatePack({
              scope: input.scope,
              packKind: input.packKind,
              packId: input.packId,
              version: input.version,
              activatedBy: actorId,
              ...(input.notes === undefined ? {} : { notes: input.notes }),
            })
          } else {
            const switched = this.#adapter.catalog.switchPack({
              scope: input.scope,
              packKind: input.packKind,
              packId: input.packId,
              version: input.version,
              activatedBy: actorId,
              ...(input.notes === undefined ? {} : { notes: input.notes }),
            })
            activated = switched.activated
            supersededPacks = switched.supersededPacks
          }

          if (input.scope === DEFAULT_WORKSPACE_SCOPE) {
            this.#syncAssemblyActivatedPack(input.packKind, input.packId, input.version, writeProfile)
          }
          return { activated, supersededPacks }
        },
        () => {
          this.#hospitalCatalog.restoreWorkspaceOverride?.(workspaceId, previousWorkspaceOverride)
        },
      )
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async activatePack(actorId: string, input: PackActivateRequest) {
    const { activated } = await this.#applyPackLifecycleAction('activate', actorId, input)
    return {
      activation: activated,
      effectiveFor: 'next-epoch' as const,
    }
  }

  async switchPack(actorId: string, input: PackSwitchRequest) {
    const { activated, supersededPacks } = await this.#applyPackLifecycleAction('switch', actorId, input)
    return {
      activated,
      supersededPacks,
      effectiveFor: 'next-epoch' as const,
    }
  }

  async rollbackPack(actorId: string, input: PackRollbackRequest) {
    assertScopeMutable(input.scope)
    try {
      const plan = this.#adapter.catalog.resolveRollbackTarget({
        scope: input.scope,
        packKind: input.packKind,
        packId: input.packId,
        ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
      })
      const targetInstalled = this.#adapter.resolveInstalledBundleDir(input.packId, plan.targetVersion)
      const isCompiledHospitalTarget =
        input.packKind === 'hospital-config-pack'
        && this.#hospitalCatalog.getCompiledPack(input.packId, plan.targetVersion) !== undefined

      // Pre-verify target bundle BEFORE mutating catalog or runtime-assembly.json.
      if (targetInstalled !== undefined || !isCompiledHospitalTarget) {
        await this.#adapter.packManager.verifyPackForLifecycle(
          input.packId,
          plan.targetVersion,
          input.packKind,
          'rollback',
        )
      }

      const activation = this.#runAtomicCatalogAndAssemblyUpdate((writeProfile) => {
        const rolledBack = this.#adapter.catalog.rollbackPack({
          scope: input.scope,
          packKind: input.packKind,
          packId: input.packId,
          ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
          activatedBy: actorId,
          ...(input.notes === undefined ? {} : { notes: input.notes }),
        })
        if (input.scope === DEFAULT_WORKSPACE_SCOPE) {
          this.#syncAssemblyActivatedPack(input.packKind, rolledBack.packId, rolledBack.version, writeProfile)
        }
        return rolledBack
      })

      return {
        activation,
        effectiveFor: 'next-epoch' as const,
      }
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async listRemotes(): Promise<RedactedRemoteView[]> {
    const remotes = this.#adapter.catalog.listRemotes()
    const results: RedactedRemoteView[] = []
    for (const remote of remotes) {
      const credential = remote.kind === 's3' || remote.kind === 'huggingface'
        ? await this.#adapter.credentialStore.get(remote.id, remote.kind)
        : undefined
      results.push({
        remote,
        hasCredentials: credential !== undefined,
        ...(credential === undefined ? {} : { redactedCredentials: redactCredential(credential) }),
      })
    }
    return results
  }

  async upsertRemote(input: RemoteUpsertRequest): Promise<RedactedRemoteView> {
    // Validate credential/remote kind compatibility BEFORE any write to SQLite so mismatches leave zero rows.
    if (input.credentials !== undefined && input.remote.kind !== input.credentials.kind) {
      throw new DataGovernanceError(
        'REMOTE_CREDENTIAL_KIND_MISMATCH',
        `Credential kind "${input.credentials.kind}" does not match remote kind "${input.remote.kind}"`,
        400,
      )
    }
    try {
      const remoteToSave = input.remote.kind === 'local'
        ? {
            ...input.remote,
            rootDir: this.#adapter.assertWritableLocalRemoteRootDir(input.remote.rootDir),
          }
        : input.remote
      const previousRemote = this.#adapter.catalog.getRemote(remoteToSave.id)
      const saved = this.#adapter.catalog.upsertRemote(remoteToSave)
      if (input.credentials !== undefined) {
        try {
          await this.#adapter.credentialStore.set(saved.id, input.credentials)
        } catch (credError) {
          // Roll back catalog_remote mutation if credential storage fails.
          if (previousRemote === undefined) {
            this.#adapter.catalog.deleteRemote(saved.id)
          } else {
            this.#adapter.catalog.upsertRemote(previousRemote)
          }
          throw credError
        }
      }
      const credential = saved.kind === 's3' || saved.kind === 'huggingface'
        ? await this.#adapter.credentialStore.get(saved.id, saved.kind)
        : undefined
      return {
        remote: saved,
        hasCredentials: credential !== undefined,
        ...(credential === undefined ? {} : { redactedCredentials: redactCredential(credential) }),
      }
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async deleteRemote(remoteId: string): Promise<{ readonly deleted: boolean; readonly remoteId: string }> {
    const deletedRemote = this.#adapter.catalog.deleteRemote(remoteId)
    const deletedCred = await this.#adapter.credentialStore.delete(remoteId)
    return {
      deleted: deletedRemote || deletedCred,
      remoteId,
    }
  }

  async testRemote(remoteId: string): Promise<RemoteTestResult> {
    const remote = this.#adapter.catalog.getRemote(remoteId)
    if (remote === undefined) {
      throw new DataGovernanceError('REMOTE_NOT_FOUND', `Remote "${remoteId}" was not found`, 404)
    }
    const startedAt = Date.now()
    try {
      const adapter = await this.#adapter.createRemoteAdapter(remote)
      const packs = await adapter.listPacks()
      return {
        ok: true,
        remoteId: remote.id,
        kind: remote.kind,
        visibility: remote.visibility,
        packCount: packs.length,
        latencyMs: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      return {
        ok: false,
        remoteId: remote.id,
        kind: remote.kind,
        visibility: remote.visibility,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: sanitizeRemoteTestError(error),
      }
    }
  }

  async listRemotePacks(remoteId: string) {
    try {
      return await this.#adapter.packManager.discoverPacks(remoteId)
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async pushPack(remoteId: string, input: RemotePushRequest) {
    try {
      if (input.bundleDir !== undefined) {
        const containedBundleDir = this.#adapter.assertContainedPath(input.bundleDir, 'bundleDir')
        const published = await this.#adapter.packManager.publishToRemote({
          remoteId,
          bundleDir: containedBundleDir,
        })
        return {
          remoteId,
          packId: published.manifest.packId,
          version: published.manifest.version,
          packKind: published.manifest.packKind,
          assetId: published.assetRecord.assetId,
        }
      }

      const packId = input.packId!
      const version = input.version!
      const installedBundle = this.#adapter.resolveInstalledBundleDir(packId, version)
      if (installedBundle !== undefined) {
        const published = await this.#adapter.packManager.publishToRemote({
          remoteId,
          bundleDir: installedBundle,
        })
        return {
          remoteId,
          packId: published.manifest.packId,
          version: published.manifest.version,
          packKind: published.manifest.packKind,
          assetId: published.assetRecord.assetId,
        }
      }

      const assetRecord = this.#adapter.catalog.getAsset(packId, version)
      if (assetRecord !== undefined && assetRecord.manifest.packKind === 'hospital-config-pack') {
        const sourceDir = this.#adapter.resolveHospitalPackSourceDir(
          packId,
          version,
          assetRecord.manifest.storage.uri,
        )
        if (sourceDir !== undefined) {
          const published = await this.#adapter.withTemporaryPackBundle(
            {
              sourceDir,
              packId,
              version,
              assetManifest: assetRecord.manifest,
            },
            bundleDir => this.#adapter.packManager.publishToRemote({ remoteId, bundleDir }),
          )
          return {
            remoteId,
            packId: published.manifest.packId,
            version: published.manifest.version,
            packKind: published.manifest.packKind,
            assetId: published.assetRecord.assetId,
          }
        }
      }

      throw new DataGovernanceError(
        'PACK_NOT_FOUND',
        `Pack ${packId}@${version} was not found locally for pushing`,
        404,
      )
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async pullPack(remoteId: string, input: RemotePullRequest) {
    try {
      const installed = await this.#adapter.packManager.installFromRemote({
        remoteId,
        packId: input.packId,
        version: input.version,
        ...(input.downloadMedia === undefined ? {} : { downloadMedia: input.downloadMedia }),
      })
      if (installed.packKind === 'hospital-config-pack') {
        // Pre-compile and cache newly installed hospital configuration pack.
        this.#hospitalCatalog.getCompiledPack(installed.packId, installed.version)
      }
      return installed
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  getAssemblyProfile(): AssemblyProfileView {
    const desiredProfile = this.#adapter.assemblyStore.readOrDefault(this.#activeBootProfile.enabledModules)
    const diff = diffAssemblyChanges(this.#activeBootProfile, desiredProfile)
    const activeSet = new Set<ClinMeshModuleId>(this.#activeBootProfile.enabledModules)
    const bootedSet = new Set<ClinMeshModuleId>(this.#bootedModuleHostModules)
    const desiredSet = new Set<ClinMeshModuleId>(desiredProfile.enabledModules)

    const reverseMap = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()
    for (const entry of CANONICAL_MODULE_CATALOG) {
      for (const dep of entry.dependsOn) {
        const list = reverseMap.get(dep) ?? []
        list.push(entry.id)
        reverseMap.set(dep, list)
      }
    }

    const modules: AssemblyModuleStatusView[] = CANONICAL_MODULE_CATALOG.map(entry => ({
      ...entry,
      requiredBy: [...(reverseMap.get(entry.id) ?? [])].toSorted(),
      booted: bootedSet.has(entry.id),
      enabled: desiredSet.has(entry.id),
      pendingRestart: activeSet.has(entry.id) !== desiredSet.has(entry.id),
    }))

    const effectiveRollback = this.#bootRollback ?? desiredProfile.lastBootRollback
    const safeMode = this.#safeMode || effectiveRollback !== undefined
    const safeModeReason = this.#safeModeReason ?? effectiveRollback?.reason
    const failedModules: ClinMeshModuleId[] = this.#failedModules.length > 0
      ? [...this.#failedModules]
      : (effectiveRollback === undefined ? [] : [effectiveRollback.failedModuleId])
    const effectiveLastKnownGood = desiredProfile.lastKnownGood ?? this.#activeBootProfile.lastKnownGood
    const lastKnownGoodModules: readonly ClinMeshModuleId[] = [
      ...(effectiveLastKnownGood?.enabledModules ?? []),
    ]

    return {
      activeModules: [...this.#activeBootProfile.enabledModules],
      bootedModuleHostModules: [...this.#bootedModuleHostModules],
      desiredProfile,
      pendingRestart: diff.requiresRestart,
      restartRequired: diff.requiresRestart,
      diff,
      ...(effectiveLastKnownGood === undefined ? {} : { lastKnownGood: effectiveLastKnownGood }),
      ...(effectiveRollback === undefined ? {} : { lastBootRollback: effectiveRollback }),
      safeMode,
      ...(safeModeReason === undefined ? {} : { safeModeReason }),
      failedModules,
      lastKnownGoodModules,
      supervisedRestartAvailable: this.#onSupervisedRestart !== undefined,
      modules,
      availableModules: CANONICAL_MODULE_CATALOG,
    }
  }

  updateAssemblyProfile(actorId: string, input: AssemblyProfileUpdateRequest): AssemblyProfileUpdateResult {
    const currentDesired = this.#adapter.assemblyStore.readOrDefault(this.#activeBootProfile.enabledModules)
    const nextEnabledModules = [...new Set(input.enabledModules)] as ClinMeshModuleId[]
    const nextEnabledSet = new Set<ClinMeshModuleId>(nextEnabledModules)

    // Validate toggle-off safety for every module being disabled first so dependent-chain blocks
    // (e.g. disabling `billing` while `inpatient`/`outpatient` are enabled) preserve exact dependentChains.
    const removedFromDesired = currentDesired.enabledModules.filter(id => !nextEnabledSet.has(id))
    for (const removedId of removedFromDesired) {
      const checkSet = [...new Set([...nextEnabledModules, removedId])]
      const toggleResult = validateToggleOff(CANONICAL_MODULE_DEFINITIONS, checkSet, removedId)
      if (!toggleResult.canDisable) {
        throw new DataGovernanceError(
          'MODULE_TOGGLE_OFF_BLOCKED',
          `Cannot disable module "${removedId}" (${toggleResult.reason ?? 'blocked'})`,
          409,
          {
            targetId: toggleResult.targetId,
            reason: toggleResult.reason,
            dependentModules: [...toggleResult.dependentModules],
            dependentChains: toggleResult.dependentChains.map(chain => [...chain]),
          },
        )
      }
    }

    // Enforce the truthful runtime toggle contract: all L1 core and unconditionally-booted
    // domain modules must remain enabled so persisted profiles never diverge from runtime boot.
    const missingRequiredModules = CANONICAL_MODULE_CATALOG.filter(
      entry => entry.tier !== 'optional' && !nextEnabledSet.has(entry.id),
    )
    if (missingRequiredModules.length > 0) {
      const firstMissing = missingRequiredModules[0]!
      const isCore = firstMissing.tier === 'core'
      throw new DataGovernanceError(
        isCore ? 'CORE_MODULE_REQUIRED' : 'RUNTIME_MODULE_REQUIRED',
        isCore
          ? `Core module "${firstMissing.id}" is mandatory and cannot be disabled`
          : `Domain module "${firstMissing.id}" is required by the ClinMesh runtime and cannot be disabled`,
        400,
        {
          targetId: firstMissing.id,
          tier: firstMissing.tier,
          missingRequiredModules: missingRequiredModules.map(entry => entry.id),
        },
      )
    }

    // Reject enabling preview modules that are not yet wired into ModuleHost so saved profiles
    // are never silently reverted to OFF on restart.
    const unimplementedEnabledModules = CANONICAL_MODULE_CATALOG.filter(
      entry => !entry.implementedInModuleHost && nextEnabledSet.has(entry.id),
    )
    if (unimplementedEnabledModules.length > 0) {
      const firstUnimplemented = unimplementedEnabledModules[0]!
      throw new DataGovernanceError(
        'MODULE_NOT_IMPLEMENTED',
        `Module "${firstUnimplemented.id}" is not yet wired into ModuleHost and cannot be enabled`,
        400,
        {
          targetId: firstUnimplemented.id,
          unimplementedModules: unimplementedEnabledModules.map(entry => entry.id),
        },
      )
    }

    // Validate complete enabled topology DAG.
    try {
      validateAndSortModules(CANONICAL_MODULE_DEFINITIONS, nextEnabledModules)
    } catch (error) {
      rethrowMappedAdapterError(error)
    }

    const nextActivatedPacks = input.activatedPacks ?? currentDesired.activatedPacks

    // Validate & collect pack updates and removals to synchronize into DataCatalogStore before writing profile.
    const plannedCatalogDeactivations: Array<{
      readonly packKind: PackKind
      readonly packId?: string
    }> = []
    const plannedCatalogSwitches: Array<{
      readonly packKind: PackKind
      readonly packId: string
      readonly version: string
    }> = []

    if (input.activatedPacks !== undefined) {
      const scalarMappings = [
        ['hospitalConfig', 'hospital-config-pack'],
        ['reference', 'reference-package'],
        ['knowledge', 'knowledge-package'],
        ['environmentBundle', 'environment-bundle'],
      ] as const

      for (const [slot, packKind] of scalarMappings) {
        const nextRef = nextActivatedPacks[slot]
        const prevRef = currentDesired.activatedPacks[slot]
        const currentActives = this.#adapter.catalog
          .listActivePacks({ scope: DEFAULT_WORKSPACE_SCOPE, packKind })
          .toSorted((left, right) => right.activationId - left.activationId)

        if (nextRef !== undefined) {
          const parsed = parsePackReference(nextRef, slot)
          this.#assertAssemblyPackReferenceValid(packKind, parsed.packId, parsed.version)

          const currentActive = currentActives[0]
          const catalogMatches = currentActive !== undefined
            && currentActive.packId === parsed.packId
            && currentActive.version === parsed.version
          if (nextRef !== prevRef || !catalogMatches) {
            plannedCatalogSwitches.push({ packKind, ...parsed })
          }
        } else if (currentActives.length > 0) {
          plannedCatalogDeactivations.push({ packKind })
        }
      }

      const arrayMappings = [
        ['casePacks', 'case-pack'],
        ['datasetPackages', 'dataset-package'],
        ['appPackages', 'app-package'],
      ] as const

      for (const [slot, packKind] of arrayMappings) {
        const nextList = nextActivatedPacks[slot] ?? []
        const prevSet = new Set(currentDesired.activatedPacks[slot] ?? [])
        const nextPackIds = new Set<string>()

        for (const ref of nextList) {
          const parsed = parsePackReference(ref, slot)
          if (nextPackIds.has(parsed.packId)) {
            throw new DataGovernanceError(
              'INVALID_PACK_REFERENCE',
              `Duplicate packId "${parsed.packId}" in assembly slot "${slot}"`,
              400,
            )
          }
          nextPackIds.add(parsed.packId)
          this.#assertAssemblyPackReferenceValid(packKind, parsed.packId, parsed.version)

          const existingActive = this.#adapter.catalog.getActivePack(
            DEFAULT_WORKSPACE_SCOPE,
            packKind,
            parsed.packId,
          )
          const catalogMatches = existingActive !== undefined && existingActive.version === parsed.version
          if (!prevSet.has(ref) || !catalogMatches) {
            plannedCatalogSwitches.push({ packKind, ...parsed })
          }
        }

        const currentActives = this.#adapter.catalog.listActivePacks({
          scope: DEFAULT_WORKSPACE_SCOPE,
          packKind,
        })
        for (const active of currentActives) {
          if (!nextPackIds.has(active.packId)) {
            plannedCatalogDeactivations.push({ packKind, packId: active.packId })
          }
        }
      }
    }

    const nextProfile: RuntimeAssemblyProfile = {
      schemaVersion: 1,
      enabledModules: nextEnabledModules,
      activatedPacks: nextActivatedPacks,
      ...(currentDesired.lastKnownGood === undefined ? {} : { lastKnownGood: currentDesired.lastKnownGood }),
      ...(currentDesired.lastBootRollback === undefined ? {} : { lastBootRollback: currentDesired.lastBootRollback }),
      updatedAt: this.#now().toISOString(),
    }

    const saved = this.#runAtomicCatalogAndAssemblyUpdate((writeProfile) => {
      // Reconcile removed/cleared packs before applying new activations so catalog never retains stale active rows.
      for (const target of plannedCatalogDeactivations) {
        this.#adapter.catalog.deactivatePack({
          scope: DEFAULT_WORKSPACE_SCOPE,
          packKind: target.packKind,
          ...(target.packId === undefined ? {} : { packId: target.packId }),
        })
      }

      // Apply synchronized catalog pack switches so hot-applicable changes take effect on the next Epoch.
      for (const target of plannedCatalogSwitches) {
        if (target.packKind === 'case-pack' || target.packKind === 'dataset-package') {
          this.#adapter.catalog.activatePack({
            scope: DEFAULT_WORKSPACE_SCOPE,
            packKind: target.packKind,
            packId: target.packId,
            version: target.version,
            activatedBy: actorId,
            notes: 'Synchronized from Runtime Assembly Profile update (applies on next Epoch)',
          })
        } else {
          this.#adapter.catalog.switchPack({
            scope: DEFAULT_WORKSPACE_SCOPE,
            packKind: target.packKind,
            packId: target.packId,
            version: target.version,
            activatedBy: actorId,
            notes: 'Synchronized from Runtime Assembly Profile update (applies on next Epoch)',
          })
        }
      }

      return writeProfile(nextProfile)
    })

    const diff = diffAssemblyChanges(this.#activeBootProfile, saved)

    return {
      requiresRestart: diff.requiresRestart,
      hotApplicableOnNewEpoch: diff.hotApplicableOnNewEpoch,
      diff,
      profile: saved,
    }
  }

  async requestRestart(actorId: string): Promise<AssemblyRestartResult> {
    if (this.#onSupervisedRestart === undefined) {
      return {
        accepted: false,
        mode: 'manual',
        command: 'pnpm dev:server',
      }
    }
    const desiredProfile = this.#adapter.assemblyStore.readOrDefault(this.#activeBootProfile.enabledModules)
    await this.#onSupervisedRestart({
      requestedBy: actorId,
      profile: desiredProfile,
    })
    return {
      accepted: true,
      mode: 'supervised',
    }
  }

  // ── Policy Gateway ────────────────────────────────────────────────────────

  getWorkspacePolicy(
    workspaceId: string,
    options?: WorkspacePolicyQueryOptions,
  ): WorkspacePolicyResponse {
    const config = this.#adapter.catalog.getWorkspacePolicyConfig(workspaceId)
    if (options?.includeAuditEvents !== true) {
      return workspacePolicyResponseSchema.parse({
        workspaceId: config.workspaceId,
        enforcementMode: config.enforcementMode,
        ...(config.updatedAt === undefined ? {} : { updatedAt: config.updatedAt }),
      })
    }
    const auditEvents = this.#adapter.catalog.listPolicyAuditEvents(
      workspaceId,
      options.auditLimit ?? 50,
    )
    return workspacePolicyResponseSchema.parse({
      workspaceId: config.workspaceId,
      enforcementMode: config.enforcementMode,
      ...(config.updatedBy === undefined ? {} : { updatedBy: config.updatedBy }),
      ...(config.updatedAt === undefined ? {} : { updatedAt: config.updatedAt }),
      auditEvents,
    })
  }

  updateWorkspacePolicy(
    workspaceId: string,
    enforcementMode: PolicyEnforcementMode,
    actorId: string,
  ): WorkspacePolicyConfig {
    return this.#adapter.catalog.runInTransaction(() => {
      const previous = this.#adapter.catalog.getWorkspacePolicyConfig(workspaceId)
      const updated = this.#adapter.catalog.setWorkspacePolicyConfig(workspaceId, enforcementMode, actorId)
      const isDowngrade = previous.enforcementMode === 'strict' && enforcementMode === 'advisory'
      const message = isDowngrade
        ? `Workspace policy enforcement downgraded from "strict" to "advisory" by ${actorId}.`
        : `Workspace policy enforcement mode set to "${enforcementMode}" (previous: "${previous.enforcementMode}") by ${actorId}.`
      this.#adapter.catalog.recordPolicyAuditEvent({
        workspaceId,
        operation: 'policy-mode-update',
        enforcementMode,
        decision: isDowngrade ? 'advisory' : 'allow',
        reasonCode: isDowngrade ? 'POLICY_MODE_DOWNGRADED_TO_ADVISORY' : 'POLICY_MODE_UPDATED',
        permanentGuardTriggered: false,
        actorId,
        message,
        advisoryWarnings: isDowngrade
          ? ['Workspace policy enforcement downgraded from strict to advisory; egress checks are now advisory-only.']
          : [],
        ...(updated.updatedAt === undefined ? {} : { recordedAt: updated.updatedAt }),
      })
      return updated
    })
  }

  evaluatePolicy(
    actor: { readonly workspaceId: string; readonly actorId?: string },
    rawInput: PolicyEvaluationRequest,
  ): PolicyEvaluationResult {
    const request = policyEvaluationRequestSchema.parse(rawInput)
    const workspaceId = actor.workspaceId
    const workspaceConfig = this.#adapter.catalog.getWorkspacePolicyConfig(workspaceId)
    // Authoritative workspace policy mode from Data Catalog SQLite cannot be downgraded by callers.
    const enforcementMode = workspaceConfig.enforcementMode

    let descriptor: PolicyEvaluationAssetDescriptor
    let resolvedAssetId: string | undefined = request.asset?.assetId ?? request.assetId
    let resolvedAssetVersion: string | undefined = request.asset?.assetVersion ?? request.assetVersion

    if (request.asset !== undefined) {
      descriptor = request.asset
    } else {
      const assetId = request.assetId!
      const record = this.#adapter.catalog.getAsset(assetId, request.assetVersion)
      if (record === undefined) {
        throw new DataGovernanceError(
          'CATALOG_ASSET_NOT_FOUND',
          `Catalog asset "${assetId}"${request.assetVersion === undefined ? '' : `@${request.assetVersion}`} was not found`,
          404,
        )
      }
      const contracts = this.#adapter.catalog
        .listContracts({ assetId: record.assetId })
        .map(item => item.contract)
      descriptor = assetManifestToPolicyDescriptor(record.manifest, contracts)
      resolvedAssetId = record.assetId
      resolvedAssetVersion = record.version
    }

    const evaluated = evaluateDataPolicy({
      asset: descriptor,
      operation: request.operation,
      enforcementMode,
      ...(request.targetEgressZone === undefined ? {} : { targetEgressZone: request.targetEgressZone }),
      ...(request.includesRowData === undefined ? {} : { includesRowData: request.includesRowData }),
      ...(request.containsCaseTruth === undefined ? {} : { containsCaseTruth: request.containsCaseTruth }),
      ...(request.containsRawPhi === undefined ? {} : { containsRawPhi: request.containsRawPhi }),
      ...(request.fieldDerivations === undefined ? {} : { fieldDerivations: request.fieldDerivations }),
    })

    if (evaluated.decision === 'deny' || evaluated.decision === 'advisory') {
      const auditEvent = this.#adapter.catalog.recordPolicyAuditEvent({
        workspaceId,
        ...(resolvedAssetId === undefined ? {} : { assetId: resolvedAssetId }),
        ...(resolvedAssetVersion === undefined ? {} : { assetVersion: resolvedAssetVersion }),
        operation: evaluated.operation,
        enforcementMode: evaluated.enforcementMode,
        decision: evaluated.decision,
        reasonCode: evaluated.reasonCode,
        permanentGuardTriggered: evaluated.permanentGuardTriggered,
        ...(request.targetEgressZone === undefined ? {} : { targetEgressZone: request.targetEgressZone }),
        ...(request.providerId === undefined ? {} : { providerId: request.providerId }),
        ...(actor.actorId === undefined ? {} : { actorId: actor.actorId }),
        message: evaluated.message,
        advisoryWarnings: evaluated.advisoryWarnings,
        recordedAt: evaluated.evaluatedAt,
      })
      return {
        ...evaluated,
        auditEventId: auditEvent.eventId,
      }
    }

    return evaluated
  }

  // ── Data Sources & DuckDB Data Profiler ───────────────────────────────────

  async listDataSources(filter?: DataSourceListQuery): Promise<DataSourceConfig[]> {
    const sources = this.#adapter.catalog.listDataSources(
      filter?.kind === undefined ? undefined : { kind: filter.kind },
    )
    const hydrated: DataSourceConfig[] = []
    for (const src of sources) {
      const hasCredentials = src.kind === 's3' || src.kind === 'huggingface'
        ? await this.#adapter.credentialStore.has(dataSourceCredentialKey(src.sourceId), src.kind)
        : false
      hydrated.push(
        dataSourceConfigSchema.parse({
          ...src,
          hasCredentials,
        }),
      )
    }
    return hydrated
  }

  async upsertDataSource(rawInput: UpsertDataSourceRequest): Promise<DataSourceConfig> {
    const parsed = upsertDataSourceRequestSchema.parse(rawInput)
    const { source, credentials } = parsed
    const secretKey = dataSourceCredentialKey(source.sourceId)

    try {
      const existing = this.#adapter.catalog.getDataSource(source.sourceId)
      const shouldPurgeExistingSecret = existing !== undefined && credentials === undefined && (
        existing.kind !== source.kind
        || (existing.kind === 's3' && source.kind === 's3' && existing.endpoint !== source.endpoint)
        || (existing.kind === 'huggingface' && source.kind === 'huggingface' && existing.hubBaseUrl !== source.hubBaseUrl)
      )
      const hadSecret = !shouldPurgeExistingSecret && (source.kind === 's3' || source.kind === 'huggingface')
        ? await this.#adapter.credentialStore.has(secretKey, source.kind)
        : false
      const nextHasCredentials = credentials !== undefined || hadSecret

      const saved = this.#adapter.catalog.upsertDataSource(source, {
        hasCredentials: nextHasCredentials,
        now: this.#now().toISOString(),
      })

      const rollbackCatalog = (): void => {
        if (existing === undefined) {
          this.#adapter.catalog.deleteDataSource(saved.sourceId)
        } else {
          const {
            hasCredentials: prevHasCredentials,
            createdAt: _prevCreatedAt,
            updatedAt: prevUpdatedAt,
            ...prevInput
          } = existing
          this.#adapter.catalog.upsertDataSource(prevInput, {
            hasCredentials: prevHasCredentials,
            now: prevUpdatedAt,
          })
        }
      }

      if (credentials !== undefined) {
        try {
          await this.#adapter.credentialStore.set(secretKey, credentials)
        } catch (credError) {
          rollbackCatalog()
          throw credError
        }
      } else if (shouldPurgeExistingSecret) {
        try {
          await this.#adapter.credentialStore.delete(secretKey)
        } catch (credError) {
          rollbackCatalog()
          throw credError
        }
      }

      const verifiedHasCredentials = saved.kind === 's3' || saved.kind === 'huggingface'
        ? await this.#adapter.credentialStore.has(secretKey, saved.kind)
        : false

      return dataSourceConfigSchema.parse({
        ...saved,
        hasCredentials: verifiedHasCredentials,
      })
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  async deleteDataSource(sourceId: string): Promise<DeleteDataSourceResponse> {
    const deletedConfig = this.#adapter.catalog.deleteDataSource(sourceId)
    const deletedSecret = await this.#adapter.credentialStore.delete(dataSourceCredentialKey(sourceId))
    return {
      deleted: deletedConfig || deletedSecret,
      sourceId,
    }
  }

  async syncDataSource(
    actor: { readonly workspaceId: string; readonly actorId?: string },
    sourceId: string,
    rawInput: DataSourceSyncRequest,
  ): Promise<DataSourceSyncResult> {
    const source = this.#adapter.catalog.getDataSource(sourceId)
    if (source === undefined) {
      throw new DataGovernanceError(
        'SOURCE_NOT_FOUND',
        `Data source "${sourceId}" was not found`,
        404,
      )
    }

    const request = dataSourceSyncRequestSchema.parse(rawInput)
    const workspaceConfig = this.#adapter.catalog.getWorkspacePolicyConfig(actor.workspaceId)
    const connector = this.#adapter.createDataSourceConnector(workspaceConfig.enforcementMode)

    try {
      const result = await connector.syncSource(source, request, {
        enforcementMode: workspaceConfig.enforcementMode,
      })

      if (result.policyDecision.decision === 'advisory') {
        this.#adapter.catalog.recordPolicyAuditEvent({
          workspaceId: actor.workspaceId,
          assetId: result.assetId,
          assetVersion: result.version,
          operation: result.policyDecision.operation,
          enforcementMode: result.policyDecision.enforcementMode,
          decision: result.policyDecision.decision,
          reasonCode: result.policyDecision.reasonCode,
          permanentGuardTriggered: result.policyDecision.permanentGuardTriggered,
          ...(actor.actorId === undefined ? {} : { actorId: actor.actorId }),
          message: result.policyDecision.message,
          advisoryWarnings: result.policyDecision.advisoryWarnings,
          recordedAt: result.policyDecision.evaluatedAt,
        })
      }

      return result
    } catch (error) {
      if (error instanceof DataSourceConnectorError && error.policyResult !== undefined) {
        this.#adapter.catalog.recordPolicyAuditEvent({
          workspaceId: actor.workspaceId,
          assetId: request.assetId,
          assetVersion: request.version,
          operation: error.policyResult.operation,
          enforcementMode: error.policyResult.enforcementMode,
          decision: error.policyResult.decision,
          reasonCode: error.policyResult.reasonCode,
          permanentGuardTriggered: error.policyResult.permanentGuardTriggered,
          ...(actor.actorId === undefined ? {} : { actorId: actor.actorId }),
          message: error.policyResult.message,
          advisoryWarnings: error.policyResult.advisoryWarnings,
          recordedAt: error.policyResult.evaluatedAt,
        })
      }
      rethrowMappedAdapterError(error)
    }
  }

  getAssetProfile(assetId: string, version?: string): DatasetProfileReport {
    const asset = this.#adapter.catalog.getAsset(assetId, version)
    if (asset === undefined) {
      throw new DataGovernanceError(
        'CATALOG_ASSET_NOT_FOUND',
        `Catalog asset "${assetId}"${version === undefined ? '' : `@${version}`} was not found`,
        404,
      )
    }

    const cached = this.#adapter.catalog.getDatasetProfile(
      asset.assetId,
      asset.version,
      asset.manifest.storage.sha256,
    )
    if (cached === undefined) {
      throw new DataGovernanceError(
        'DATASET_PROFILE_NOT_FOUND',
        `No cached dataset profile exists for "${asset.assetId}@${asset.version}"`,
        404,
      )
    }

    return datasetProfileReportSchema.parse({
      ...cached,
      cached: true,
    })
  }

  async profileAsset(
    assetId: string,
    rawInput?: ProfileAssetRequest,
  ): Promise<DatasetProfileReport> {
    const request = profileAssetRequestSchema.parse(rawInput ?? {})
    const asset = this.#adapter.catalog.getAsset(assetId, request.version)
    if (asset === undefined) {
      throw new DataGovernanceError(
        'CATALOG_ASSET_NOT_FOUND',
        `Catalog asset "${assetId}"${request.version === undefined ? '' : `@${request.version}`} was not found`,
        404,
      )
    }

    try {
      const target = this.#adapter.resolveAssetFileForProfiling(asset)
      const effectiveFormat = request.format ?? target.format
      return await this.#adapter.profileAssetFile({
        assetId: asset.assetId,
        version: asset.version,
        filePath: target.filePath,
        allowedLocalRoots: target.allowedLocalRoots,
        ...(effectiveFormat === undefined ? {} : { format: effectiveFormat }),
        ...(asset.manifest.storage.sha256 === undefined ? {} : { sha256: asset.manifest.storage.sha256 }),
        forceRefresh: request.forceRefresh,
      })
    } catch (error) {
      rethrowMappedAdapterError(error)
    }
  }

  #assertAssemblyPackReferenceValid(
    packKind: PackKind,
    packId: string,
    version: string,
  ): void {
    const installedManifest = this.#adapter.readInstalledPackManifest(packId, version)
    if (installedManifest !== undefined) {
      if (installedManifest.packKind !== packKind) {
        throw new DataGovernanceError(
          'PACK_KIND_MISMATCH',
          `Installed pack ${packId}@${version} has packKind "${installedManifest.packKind}", expected "${packKind}"`,
          400,
        )
      }
      return
    }

    if (packKind === 'hospital-config-pack') {
      const compiled = this.#hospitalCatalog.getCompiledPack(packId, version)
      if (compiled === undefined) {
        throw new DataGovernanceError(
          'HOSPITAL_PACK_NOT_FOUND',
          `Hospital configuration pack ${packId}@${version} is not installed or registered`,
          404,
        )
      }
      return
    }

    const catalogAsset = this.#adapter.catalog.getAsset(packId, version)
    if (catalogAsset !== undefined) {
      if (catalogAsset.manifest.packKind !== packKind) {
        throw new DataGovernanceError(
          'PACK_KIND_MISMATCH',
          `Catalog asset ${packId}@${version} has packKind "${catalogAsset.manifest.packKind}", expected "${packKind}"`,
          400,
        )
      }
      return
    }

    throw new DataGovernanceError(
      'PACK_NOT_FOUND',
      `Pack ${packKind} ${packId}@${version} is not installed or registered in Data Catalog`,
      404,
    )
  }

  #runAtomicCatalogAndAssemblyUpdate<T>(
    fn: (writeProfile: (profile: RuntimeAssemblyProfile) => RuntimeAssemblyProfile) => T,
    onRollback?: () => void,
  ): T {
    const hadExistingProfileFile = this.#adapter.assemblyStore.exists()
    const previousPersistedProfile = hadExistingProfileFile ? this.#adapter.assemblyStore.read() : undefined
    let wroteProfile = false

    try {
      return this.#adapter.catalog.runInTransaction(() =>
        fn((profile) => {
          const written = this.#adapter.assemblyStore.write(profile)
          wroteProfile = true
          return written
        }),
      )
    } catch (error) {
      // If assemblyStore.write() succeeded before SQLite COMMIT failed, compensate by restoring the prior profile file.
      if (wroteProfile) {
        try {
          if (previousPersistedProfile !== undefined) {
            this.#adapter.assemblyStore.write(previousPersistedProfile)
          } else if (!hadExistingProfileFile) {
            this.#adapter.assemblyStore.removeIfExists()
          }
        } catch {
          // Best-effort compensation: preserve the original transaction/commit error.
        }
      }
      try {
        onRollback?.()
      } catch {
        // Best-effort compensation: preserve the original error.
      }
      throw error
    }
  }

  #syncAssemblyActivatedPack(
    packKind: PackKind,
    packId: string,
    version: string,
    writeProfile: (profile: RuntimeAssemblyProfile) => RuntimeAssemblyProfile = profile =>
      this.#adapter.assemblyStore.write(profile),
  ): void {
    const current = this.#adapter.assemblyStore.readOrDefault(this.#activeBootProfile.enabledModules)
    writeProfile({
      ...current,
      activatedPacks: updateActivatedPackSlot(current.activatedPacks, packKind, packId, version),
      updatedAt: this.#now().toISOString(),
    })
  }

  close(): void {
    this.#adapter.close()
  }
}
