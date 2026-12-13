import { dirname } from 'node:path'
import {
  agentWriteApprovalReadResponseSchema,
  type AgentWriteApprovalReadResponse,
  type AgentWriteApprovalUpdateInput,
  type AgentWriteApprovalUpdateResponse,
} from '@clinmesh/contracts/agent-actions'
import {
  isTier2ProposableOperation,
  listHisOperations,
  listTier2ProposableOperations,
} from '@clinmesh/contracts/his-operations'
import {
  clinMeshAssetManifestSchema,
  safeSingleSegmentIdSchema,
  type ClinMeshAssetManifest,
  type PackKind,
} from '@clinmesh/contracts/data-foundation'
import {
  INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
  confirmIntegrationAssessmentDataSchema,
  createDefaultIntegrationAssessmentChecklist,
  integrationAssessmentChecklistSchema,
  integrationAssessmentStateResponseSchema,
  probeIntegrationEndpointDataSchema,
  proposeIntegrationAssessmentDataSchema,
  type ConfirmIntegrationAssessmentInput,
  type ConfirmIntegrationAssessmentResponse,
  type IntegrationAssessmentConfirmedRecord,
  type IntegrationAssessmentDraftRecord,
  type IntegrationAssessmentStateResponse,
  type PortIntegrationAssessment,
  type ProbeIntegrationEndpointInput,
  type ProbeIntegrationEndpointResponse,
  type ProposeIntegrationAssessmentInput,
  type ProposeIntegrationAssessmentResponse,
} from '@clinmesh/contracts/integration-assessment'
import type { ReferenceDataReleaseSummary } from '@clinmesh/contracts/reference-data'
import {
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type GuidelineVerificationLevel,
  type ReferenceDataLevel,
} from '@clinmesh/contracts/runtime-assembly'
import { REFERENCE_DATA_PACKAGE_ID } from '@clinmesh/data-foundation/repo-inventory'
import { z } from 'zod'
import { BUILTIN_REFERENCE_SEED_PAYLOAD_PATH } from '../../../runtime-asset-paths.ts'
import {
  CAPABILITY_PORT_KEYS,
  CLINMESH_MODULE_CATALOG,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH,
  DeploymentPolicyService,
  ModuleGraphError,
  capabilityMatrixResponseSchema,
  computeCapabilityReadOnly,
  createDefaultRuntimeAssemblyProfile,
  deploymentPolicyResponseSchema,
  diffAssemblyChanges,
  resolveActorKind,
  resolveDeploymentPolicy,
  validateAndSortModules,
  validateToggleOff,
  type ActivatedPacks,
  type ActorContext,
  type AgentWriteApprovalMode,
  type BootRollbackRecord,
  type CapabilityAccessLevel,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type CapabilitySyncStatus,
  type ClinMeshModuleId,
  type CommandExecutor,
  type DeploymentPolicy,
  type DeploymentPolicyResponse,
  type LaunchSignatureMode,
  type ModuleDefinition,
  type ModuleWorld,
  type MutableDeploymentPolicyGuard,
  type RuntimeAssemblyProfile,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
} from '../../../kernel/index.ts'
import type { HospitalCatalogPort } from '../../hospital-catalog/ports.ts'
import {
  CANONICAL_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
  DataGovernanceError,
  assertScopeMutable,
  type AssemblyProfileUpdateRequest,
  type CatalogAssetsQuery,
  type PackActivateRequest,
  type PackExportRequest,
  type PackImportRequest,
  type PackListQuery,
  type PackRollbackRequest,
  type PackSwitchRequest,
  type PackVerifyRequest,
} from '../domain/schemas.ts'
import {
  DataFoundationAdapter,
  RemoteVisibilityViolationError,
  redactCredential,
  type DataFoundationAdapterOptions,
} from '../infra/data-foundation-adapter.ts'
import {
  type IntegrationAssessmentDocument,
} from '../infra/integration-assessment-store.ts'
import {
  IntegrationEndpointProber,
  type IntegrationProbeEndpointEntry,
} from '../infra/integration-endpoint-prober.ts'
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
  RemoteDistributionHostSupport,
  SupervisedRestartHandler,
} from '../ports.ts'

const CANONICAL_MODULE_DEFINITIONS: readonly ModuleDefinition[] = CANONICAL_MODULE_CATALOG.map(entry => ({
  id: entry.id,
  layer: entry.layer,
  tier: entry.tier,
  worlds: entry.worlds,
  requires: entry.dependsOn,
  register() {
    // Structural metadata used by assembly topology validation.
  },
}))

function workspaceIdFromScope(scope: string, defaultWorkspaceId: string): string {
  if (scope.startsWith('workspace:')) {
    return scope.slice('workspace:'.length)
  }
  return defaultWorkspaceId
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
  if (error instanceof ModuleGraphError) {
    return new DataGovernanceError(error.code, error.message, 409, {
      ...(error.moduleId === undefined ? {} : { moduleId: error.moduleId }),
      ...(error.missingDependencies === undefined ? {} : { missingDependencies: [...error.missingDependencies] }),
      ...(error.cycle === undefined ? {} : { cycle: [...error.cycle] }),
      ...(error.worldMode === undefined ? {} : { worldMode: error.worldMode }),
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
  }
}

const BUILTIN_REFERENCE_SEED_SOURCE_ID = 'clinmesh-preview-reference-seed'

export function createBuiltinReferenceSeedAsset(release: ReferenceDataReleaseSummary | undefined): ClinMeshAssetManifest {
  const source = release?.sources.find(item => item.sourceId === BUILTIN_REFERENCE_SEED_SOURCE_ID)
  if (release === undefined || source === undefined) throw new Error('内置参考种子发布缺少来源登记')
  return clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: REFERENCE_DATA_PACKAGE_ID,
    version: release.releaseId,
    category: 'reference',
    packKind: 'reference-package',
    title: 'ClinMesh 内置参考种子',
    classification: 'synthetic',
    origin: 'authored-synthetic',
    source: { publisher: 'ClinMesh', sourceId: source.sourceId, url: source.sourceUrl, retrievedAt: source.retrievedAt },
    license: { id: source.licenseId, redistribution: true },
    storage: { format: 'json', uri: BUILTIN_REFERENCE_SEED_PAYLOAD_PATH, sha256: source.checksum },
    createdAt: release.createdAt,
  })
}

export interface DataGovernanceServiceOptions extends DataFoundationAdapterOptions {
  readonly hospitalCatalog: HospitalCatalogPort
  readonly builtinReferenceAsset?: ClinMeshAssetManifest
  readonly mountedReferenceReleaseId?: string | undefined
  readonly referenceDataLevel?: ReferenceDataLevel
  readonly guidelineVerificationLevel?: GuidelineVerificationLevel
  readonly commands?: CommandExecutor
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly initialDeploymentPolicy?: DeploymentPolicy
  readonly integrationProbeEndpoints?: readonly IntegrationProbeEndpointEntry[]
  readonly onPremLlmEndpoints?: readonly string[]
  readonly allowPrivateHosts?: readonly string[]
  readonly probeFetchImpl?: typeof fetch
  readonly bootedModuleHostModules?: readonly ClinMeshModuleId[]
  readonly initialCapabilityScope?: CapabilityScope
  readonly initialEnabledModules?: readonly ClinMeshModuleId[]
  readonly initialWorldMode?: ModuleWorld
  readonly isPluginInstalled?: ((id: ClinMeshModuleId) => boolean) | undefined
  readonly workspaceId?: string
  readonly onSupervisedRestart?: SupervisedRestartHandler
  /** Optional provider supplying real-time inbound port `syncStatus` (`'ok' | 'interrupted'`). */
  readonly portSyncStatusProvider?: (
    scope: { readonly workspaceId: string; readonly epoch: string },
  ) => Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>
  /** Optional provider supplying live clinical room launch signature mode (`'disabled' | 'asymmetric' | 'hmac-degraded'`). */
  readonly launchSignatureModeProvider?: () => LaunchSignatureMode
  /** When `false` (e.g. explicit slice boot), keeps the seeded initial profile in memory without persisting it to disk. */
  readonly persistInitialProfile?: boolean
}

export class DataGovernanceService implements DataGovernancePort {
  readonly #adapter: DataFoundationAdapter
  readonly #defaultWorkspaceId: string
  readonly #builtinReferenceAsset: ClinMeshAssetManifest | undefined
  readonly #mountedReferenceReleaseId: string | undefined
  readonly #referenceDataLevel: ReferenceDataLevel
  readonly #guidelineVerificationLevel: GuidelineVerificationLevel
  readonly #defaultWorkspaceScope: string
  readonly #hospitalCatalog: HospitalCatalogPort
  readonly #isPluginInstalled: (id: ClinMeshModuleId) => boolean
  readonly #commands: CommandExecutor | undefined
  readonly #deploymentPolicy: MutableDeploymentPolicyGuard
  readonly #integrationProber: IntegrationEndpointProber
  #bootedModuleHostModules: readonly ClinMeshModuleId[]
  #actualPortProviders: Partial<Record<CapabilityPortKey, CapabilityProvider>> | undefined
  #safeMode = false
  #safeModeReason: string | undefined
  #failedModules: readonly ClinMeshModuleId[] = []
  #bootRollback: BootRollbackRecord | undefined
  readonly #onSupervisedRestart: SupervisedRestartHandler | undefined
  readonly #now: () => Date
  #portSyncStatusProvider: (
    (scope: { readonly workspaceId: string; readonly epoch: string }) => Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>
  ) | undefined
  #launchSignatureModeProvider: (() => LaunchSignatureMode) | undefined
  #activeBootProfile: RuntimeAssemblyProfile

  constructor(options: DataGovernanceServiceOptions) {
    this.#adapter = new DataFoundationAdapter(options)
    try {
      this.#defaultWorkspaceId = options.workspaceId ?? 'workspace-demo'
      this.#defaultWorkspaceScope = `workspace:${this.#defaultWorkspaceId}`
      this.#hospitalCatalog = options.hospitalCatalog
      this.#isPluginInstalled = options.isPluginInstalled ?? (() => true)
      this.#commands = options.commands
      this.#bootedModuleHostModules = [...(options.bootedModuleHostModules ?? ['identity', 'hospital-catalog', 'data-governance'])]
      this.#onSupervisedRestart = options.onSupervisedRestart
      this.#portSyncStatusProvider = options.portSyncStatusProvider
      this.#builtinReferenceAsset = options.builtinReferenceAsset
      this.#mountedReferenceReleaseId = options.mountedReferenceReleaseId
      this.#referenceDataLevel = options.referenceDataLevel ?? DEFAULT_REFERENCE_DATA_LEVEL
      this.#guidelineVerificationLevel = options.guidelineVerificationLevel ?? DEFAULT_GUIDELINE_VERIFICATION_LEVEL
      this.#launchSignatureModeProvider = options.launchSignatureModeProvider
      this.#now = options.now ?? (() => new Date())

      // Wire DataCatalogStore and installed pack payload resolution into HospitalCatalogPort.
      this.#hospitalCatalog.attachCatalogStore(this.#adapter.catalog)
      this.#hospitalCatalog.registerPackPayloadResolver((packId, version) => (
        this.#adapter.resolveInstalledPayloadDir(packId, version)
      ))

      // Initialize or read RuntimeAssemblyProfile snapshot at boot.
      const activePack = this.#hospitalCatalog.getActivePack(this.#defaultWorkspaceId)
      const existingProfile = this.#adapter.assemblyStore.read()
      if (existingProfile !== undefined) {
        this.#activeBootProfile = existingProfile
      } else {
        const nowDate = this.#now()
        const nowIso = nowDate.toISOString()
        const worldMode = options.initialWorldMode ?? 'sandbox'
        const seedModules = [...(options.initialEnabledModules ?? DEFAULT_ENABLED_MODULE_IDS)]
        const initialProfile = createDefaultRuntimeAssemblyProfile({
          worldMode,
          capabilityScope: options.initialCapabilityScope
            ?? (worldMode === 'live' ? 'specialist-lite' : 'full-hospital'),
          enabledModules: seedModules,
          paymentGatePolicy: 'required',
          ...(options.initialDeploymentPolicy === undefined ? {} : { deploymentPolicy: options.initialDeploymentPolicy }),
          activatedPacks: {
            hospitalConfig: `${activePack.packId}@${activePack.version}`,
          },
          lastKnownGood: {
            enabledModules: seedModules,
            verifiedAt: nowIso,
          },
          now: () => nowDate,
        })
        this.#activeBootProfile = options.persistInitialProfile === false
          ? initialProfile
          : this.#adapter.assemblyStore.write(initialProfile)
      }

      this.#deploymentPolicy = options.deploymentPolicy ?? new DeploymentPolicyService({
        worldMode: this.#activeBootProfile.worldMode,
        initialPolicy: options.initialDeploymentPolicy ?? this.#activeBootProfile.deploymentPolicy,
      })
      if (
        options.deploymentPolicy !== undefined
        && this.#activeBootProfile.deploymentPolicy !== undefined
        && options.initialDeploymentPolicy === undefined
      ) {
        this.#deploymentPolicy.setPolicy(resolveDeploymentPolicy(
          this.#activeBootProfile.deploymentPolicy,
          this.#activeBootProfile.worldMode,
          { isDevelopmentMode: this.#deploymentPolicy.isDevelopmentMode },
        ))
      }

      this.#integrationProber = new IntegrationEndpointProber({
        deploymentPolicy: this.#deploymentPolicy,
        integrationProbeEndpoints: options.integrationProbeEndpoints,
        onPremLlmEndpoints: options.onPremLlmEndpoints,
        allowPrivateHosts: options.allowPrivateHosts,
        fetchImpl: options.probeFetchImpl,
        now: this.#now,
      })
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

  get remoteHost(): RemoteDistributionHostSupport {
    return {
      credentialStore: this.#adapter.credentialStore,
      assertWritableLocalRemoteRootDir: rootDir => this.#adapter.assertWritableLocalRemoteRootDir(rootDir),
      assertContainedPath: (candidatePath, fieldName) => this.#adapter.assertContainedPath(candidatePath, fieldName),
      resolveInstalledBundleDir: (packId, version) => this.#adapter.resolveInstalledBundleDir(packId, version),
      resolveHospitalPackSourceDir: (packId, version, storageUri) => (
        this.#adapter.resolveHospitalPackSourceDir(packId, version, storageUri)
      ),
      withTemporaryPackBundle: (input, work) => this.#adapter.withTemporaryPackBundle(input, work),
      createRemoteAdapter: remote => this.#adapter.createRemoteAdapter(remote),
      redactCredential,
    }
  }

  syncActiveBootState(state: ActiveBootStateSyncInput): void {
    this.#activeBootProfile = state.activeProfile
    this.#bootedModuleHostModules = [...state.bootedModules]
    if (state.actualPortProviders !== undefined) {
      this.#actualPortProviders = { ...state.actualPortProviders }
    }
    this.#safeMode = state.safeMode
    this.#bootRollback = state.lastBootRollback
    this.#safeModeReason = state.safeModeReason ?? state.lastBootRollback?.reason
    this.#failedModules = state.failedModules !== undefined
      ? [...state.failedModules]
      : (state.lastBootRollback === undefined ? [] : [state.lastBootRollback.failedModuleId])
    this.#deploymentPolicy.setPolicy(resolveDeploymentPolicy(
      state.activeProfile.deploymentPolicy,
      state.activeProfile.worldMode,
      { isDevelopmentMode: this.#deploymentPolicy.isDevelopmentMode },
    ))
  }

  setActualPortProviders(providers: Partial<Record<CapabilityPortKey, CapabilityProvider>>): void {
    this.#actualPortProviders = { ...providers }
  }

  setBootedModuleHostModules(modules: readonly ClinMeshModuleId[]): void {
    this.#bootedModuleHostModules = [...modules]
  }

  setPortSyncStatusProvider(
    provider: ((scope: { readonly workspaceId: string; readonly epoch: string }) => Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>) | undefined,
  ): void {
    this.#portSyncStatusProvider = provider
  }

  setLaunchSignatureModeProvider(
    provider: (() => LaunchSignatureMode) | undefined,
  ): void {
    this.#launchSignatureModeProvider = provider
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
      scope: this.#defaultWorkspaceScope,
      packKind: 'hospital-config-pack',
    })
    if (activeHospital.length === 0) {
      const activePack = this.#hospitalCatalog.getActivePack(this.#defaultWorkspaceId)
      this.#adapter.catalog.activatePack({
        scope: this.#defaultWorkspaceScope,
        packKind: 'hospital-config-pack',
        packId: activePack.packId,
        version: activePack.version,
        activatedBy: 'system-boot',
        notes: 'Initial workspace hospital configuration pack binding',
      })
    }

    if (this.#builtinReferenceAsset !== undefined) this.#adapter.catalog.registerAsset(this.#builtinReferenceAsset)

    const defaultLayerSeeds = [
      {
        packKind: 'reference-package',
        preferredAssetId: REFERENCE_DATA_PACKAGE_ID,
        notes: 'Initial workspace reference data package binding',
      },
      {
        packKind: 'knowledge-package',
        preferredAssetId: 'clinmesh-guidelines',
        notes: 'Initial workspace clinical knowledge package binding',
      },
      ...(this.#activeBootProfile.worldMode === 'live'
        ? []
        : [{
            packKind: 'case-pack',
            preferredAssetId: 'clinmesh-authored-cases',
            notes: 'Initial workspace authored case pack binding',
          }] as const),
    ] as const

    for (const seed of defaultLayerSeeds) {
      const existing = this.#adapter.catalog.listActivePacks({
        scope: this.#defaultWorkspaceScope,
        packKind: seed.packKind,
      })
      if (seed.packKind === 'reference-package') {
        const current = existing.at(0)
        const builtin = this.#builtinReferenceAsset
        const isAutomatic = current?.packId === seed.preferredAssetId && current.activatedBy === 'system-boot'
        const wasBuiltin = isAutomatic
          && this.#adapter.catalog.getAsset(current.packId, current.version)?.manifest.source.sourceId === BUILTIN_REFERENCE_SEED_SOURCE_ID
        const effectiveVersion = builtin?.version ?? (wasBuiltin ? this.#mountedReferenceReleaseId : undefined)
        if (effectiveVersion !== undefined && (current === undefined || isAutomatic)) {
          if (current?.version !== effectiveVersion) {
            this.#adapter.catalog.activatePack({
              scope: this.#defaultWorkspaceScope,
              packKind: seed.packKind,
              packId: seed.preferredAssetId,
              version: effectiveVersion,
              activatedBy: 'system-boot',
              notes: seed.notes,
            })
          }
          continue
        }
      }
      if (existing.length > 0) continue
      const candidates = this.#adapter.catalog.listAssets({ packKind: seed.packKind })
      const chosen = candidates.find(item => item.assetId === seed.preferredAssetId) ?? candidates[0]
      if (chosen === undefined) continue
      this.#adapter.catalog.activatePack({
        scope: this.#defaultWorkspaceScope,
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
    const scope = input.scope ?? this.#defaultWorkspaceScope
    assertScopeMutable(scope)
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
      const workspaceId = workspaceIdFromScope(scope, this.#defaultWorkspaceId)
      const previousWorkspaceOverride = this.#hospitalCatalog.snapshotWorkspaceOverride?.(workspaceId)

      return this.#runAtomicCatalogAndAssemblyUpdate(
        (writeProfile) => {
          let activated: Awaited<ReturnType<DataGovernancePort['switchPack']>>['activated']
          let supersededPacks: Awaited<ReturnType<DataGovernancePort['switchPack']>>['supersededPacks'] = []

          if (installedBundle !== undefined) {
            if (mode === 'activate') {
              activated = this.#adapter.catalog.activatePack({
                scope,
                packKind: input.packKind,
                packId: input.packId,
                version: input.version,
                activatedBy: actorId,
                ...(input.notes === undefined ? {} : { notes: input.notes }),
              })
            } else {
              const switched = this.#adapter.catalog.switchPack({
                scope,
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
                scope,
                packKind: input.packKind,
              })
              this.#hospitalCatalog.switchWorkspacePack({
                workspaceId,
                scope,
                packId: input.packId,
                version: input.version,
                packDir: validatedPackDir,
                activatedBy: actorId,
                ...(input.notes === undefined ? {} : { notes: input.notes }),
              })
              const active = this.#adapter.catalog.getActivePack(scope, input.packKind, input.packId)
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
                  scope,
                  packKind: input.packKind,
                  packId: compiled.packId,
                  version: compiled.version,
                  activatedBy: actorId,
                  ...(input.notes === undefined ? {} : { notes: input.notes }),
                })
              } else {
                const switched = this.#adapter.catalog.switchPack({
                  scope,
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
              scope,
              packKind: input.packKind,
              packId: input.packId,
              version: input.version,
              activatedBy: actorId,
              ...(input.notes === undefined ? {} : { notes: input.notes }),
            })
          } else {
            const switched = this.#adapter.catalog.switchPack({
              scope,
              packKind: input.packKind,
              packId: input.packId,
              version: input.version,
              activatedBy: actorId,
              ...(input.notes === undefined ? {} : { notes: input.notes }),
            })
            activated = switched.activated
            supersededPacks = switched.supersededPacks
          }

          if (scope === this.#defaultWorkspaceScope) {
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
    const scope = input.scope ?? this.#defaultWorkspaceScope
    assertScopeMutable(scope)
    try {
      const plan = this.#adapter.catalog.resolveRollbackTarget({
        scope,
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
          scope,
          packKind: input.packKind,
          packId: input.packId,
          ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
          activatedBy: actorId,
          ...(input.notes === undefined ? {} : { notes: input.notes }),
        })
        if (scope === this.#defaultWorkspaceScope) {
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

  getAssemblyProfile(scope?: { readonly workspaceId: string; readonly epoch: string }): AssemblyProfileView {
    const desiredProfile = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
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
      installed: entry.tier === 'optional' ? this.#isPluginInstalled(entry.id) : true,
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
      capabilityMatrix: this.#buildEffectiveCapabilityMatrix(bootedSet, scope),
      deploymentPolicy: this.#deploymentPolicy.getPolicy(),
      plugins: this.#buildPluginCapabilities(bootedSet),
      launchSignature: this.#launchSignatureModeProvider?.() ?? 'disabled',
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

  #buildPluginCapabilities(bootedSet: ReadonlySet<ClinMeshModuleId>): CapabilityPluginStatus[] {
    return CLINMESH_MODULE_CATALOG
      .filter(entry => entry.tier === 'optional')
      .map((entry) => {
        const enabled = bootedSet.has(entry.id)
        const blockedPolicy = enabled
          ? entry.requiredDeploymentPolicies?.find(policyKey => !this.#deploymentPolicy.isAllowed(policyKey))
          : undefined
        return {
          moduleId: entry.id,
          enabled,
          ...(blockedPolicy === undefined
            ? {}
            : {
                readOnlyDegraded: true,
                writeDisabledByPolicy: blockedPolicy,
              }),
        }
      })
  }

  #buildEffectiveCapabilityMatrix(
    bootedSet: ReadonlySet<ClinMeshModuleId>,
    scope?: { readonly workspaceId: string; readonly epoch: string },
  ): readonly CapabilityMatrixItem[] {
    // 无 ModuleHost 独立单测时的回退表：仅 9 个由内置模块真实注册的端口具备默认内置提供方，
    // `external-clinical-write` 与 `patient-channel` 默认均由内核注册为 `unconnected`。
    const builtInOwnersByPort: Readonly<Record<CapabilityPortKey, readonly ClinMeshModuleId[]>> = {
      'staff-identity': ['identity'],
      'patient-encounter-feed': ['outpatient'],
      'service-request-feed': ['diagnostics'],
      'diagnostic-report-feed': ['diagnostics'],
      'critical-alert-status': ['diagnostics'],
      'medication-list': ['pharmacy'],
      'payment-gate-policy': ['billing'],
      'charge-capture': ['billing'],
      'external-clinical-write': [],
      'external-evidence-source': ['clinical-evidence'],
      'patient-channel': [],
    }
    const syncStatusByPort = scope === undefined ? undefined : this.#portSyncStatusProvider?.(scope)

    return CAPABILITY_PORT_KEYS.map((portKey) => {
      const configured = this.#activeBootProfile.capabilityBindings[portKey]
      const configuredProvider: CapabilityProvider = configured?.provider ?? 'unconnected'

      let actualProvider: CapabilityProvider
      if (this.#actualPortProviders !== undefined) {
        actualProvider = this.#actualPortProviders[portKey] ?? 'unconnected'
      } else if (configuredProvider === 'internal') {
        actualProvider = builtInOwnersByPort[portKey].some(owner => bootedSet.has(owner))
          ? 'internal'
          : 'unconnected'
      } else {
        actualProvider = configuredProvider
      }

      const syncStatus = syncStatusByPort?.[portKey]
      const syncStatusField = syncStatus === undefined ? {} : { syncStatus }
      const configuredProviderField = configuredProvider !== actualProvider
        ? { configuredProvider }
        : {}

      if (actualProvider === 'unconnected') {
        const isPatientChannel = portKey === 'patient-channel'
        const sourceLabelZh = configuredProvider === 'external-adapter' && configured !== undefined
          ? (isPatientChannel
              ? `未接入（已配置外部适配器：${configured.sourceLabelZh}，未注入实现；采用人工触达）`
              : `未接入（已配置外部适配器：${configured.sourceLabelZh}，未注入实现）`)
          : configuredProvider === 'unconnected' && configured !== undefined
            ? configured.sourceLabelZh
            : isPatientChannel
              ? DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH
              : DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH
        return {
          portKey,
          provider: 'unconnected' as const,
          ...configuredProviderField,
          accessLevel: 'L0.5-upload' as const,
          readOnly: true,
          sourceLabelZh,
          ...(isPatientChannel ? { outreachMode: 'manual-contact' as const } : {}),
          ...syncStatusField,
        }
      }

      if (actualProvider === 'internal') {
        const accessLevel: CapabilityAccessLevel = configured?.provider === 'internal'
          ? configured.accessLevel
          : 'full-internal'
        const sourceLabelZh = configured?.provider === 'internal'
          ? configured.sourceLabelZh
          : DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH
        return {
          portKey,
          provider: 'internal' as const,
          ...configuredProviderField,
          accessLevel,
          readOnly: computeCapabilityReadOnly('internal', accessLevel),
          sourceLabelZh,
          ...syncStatusField,
        }
      }

      const accessLevel: CapabilityAccessLevel = configured?.provider === 'external-adapter'
        ? configured.accessLevel
        : (configured !== undefined && configured.accessLevel !== 'full-internal'
            ? configured.accessLevel
            : 'L1-readonly')
      const sourceLabelZh = configured?.provider === 'external-adapter'
        ? configured.sourceLabelZh
        : '外部适配器'
      return {
        portKey,
        provider: 'external-adapter' as const,
        ...configuredProviderField,
        accessLevel,
        readOnly: computeCapabilityReadOnly('external-adapter', accessLevel),
        sourceLabelZh,
        ...(portKey === 'patient-channel' ? { outreachMode: 'automatic-port' as const } : {}),
        ...syncStatusField,
      }
    })
  }

  getCapabilities(options: {
    readonly roleCode?: string | undefined
    readonly workspaceId?: string | undefined
    readonly epoch?: string | undefined
  } = {}): CapabilityMatrixResponse {
    const bootedSet = new Set<ClinMeshModuleId>(this.#bootedModuleHostModules)
    const scope = options.workspaceId !== undefined && options.epoch !== undefined
      ? { workspaceId: options.workspaceId, epoch: options.epoch }
      : undefined
    return capabilityMatrixResponseSchema.parse({
      items: this.#buildEffectiveCapabilityMatrix(bootedSet, scope),
      referenceDataLevel: this.#referenceDataLevel,
      guidelineVerificationLevel: bootedSet.has('clinical-evidence') ? this.#guidelineVerificationLevel : DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
      plugins: this.#buildPluginCapabilities(bootedSet),
      deploymentPolicy: this.#deploymentPolicy.toCapabilityMatrixItems(options),
      launchSignature: this.#launchSignatureModeProvider?.() ?? 'disabled',
      agentWriteApproval: this.#buildCapabilityAgentWriteApproval(bootedSet),
    })
  }

  getEffectiveAgentWriteApprovalMode(operationId: string): AgentWriteApprovalMode {
    const configured = this.#activeBootProfile.agentWriteApproval?.operations
    return configured?.[operationId] ?? 'per-item'
  }

  #buildCapabilityAgentWriteApproval(bootedSet: ReadonlySet<ClinMeshModuleId>) {
    return listTier2ProposableOperations({
      enabledModules: bootedSet,
      worldMode: this.#activeBootProfile.worldMode,
    })
      .toSorted((left, right) => left.id.localeCompare(right.id))
      .map(operation => ({
        operationId: operation.id,
        mode: this.getEffectiveAgentWriteApprovalMode(operation.id),
      }))
  }

  #buildAgentWriteApprovalReadResponse(
    desired: RuntimeAssemblyProfile,
  ): AgentWriteApprovalReadResponse {
    const bootedSet = new Set<ClinMeshModuleId>(this.#bootedModuleHostModules)
    const configured = desired.agentWriteApproval?.operations ?? {}
    const proposableOps = listTier2ProposableOperations({
      enabledModules: bootedSet,
      worldMode: this.#activeBootProfile.worldMode,
    }).toSorted((left, right) => (
      left.ownerModule.localeCompare(right.ownerModule) || left.id.localeCompare(right.id)
    ))

    const operations: Record<string, AgentWriteApprovalMode> = {}
    const items = proposableOps.map((operation) => {
      const explicitMode = configured[operation.id]
      const mode: AgentWriteApprovalMode = explicitMode ?? 'per-item'
      operations[operation.id] = mode
      return {
        operationId: operation.id,
        summary: operation.summary,
        ownerModule: operation.ownerModule,
        roles: [...operation.roles],
        worlds: [...operation.worlds],
        mode,
        isCustom: explicitMode !== undefined && explicitMode !== 'per-item',
      }
    })

    return agentWriteApprovalReadResponseSchema.parse({
      assemblyVersion: desired.updatedAt,
      operations,
      items,
      updatedAt: desired.updatedAt,
    })
  }

  getAgentWriteApproval(actor: ActorContext): AgentWriteApprovalReadResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can read Tier-2 agent write approval settings',
        403,
      )
    }
    if (resolveActorKind(actor) !== 'human') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Tier-2 agent write approval settings are restricted to human administrators',
        403,
      )
    }
    const desired = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
    return this.#buildAgentWriteApprovalReadResponse(desired)
  }

  updateAgentWriteApproval(
    actor: ActorContext,
    input: AgentWriteApprovalUpdateInput,
    idempotencyKey: string,
  ): AgentWriteApprovalUpdateResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can update Tier-2 agent write approval settings',
        403,
      )
    }
    if (resolveActorKind(actor) !== 'human') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Tier-2 agent write approval updates are restricted to human administrators',
        403,
      )
    }
    if (this.#commands === undefined) {
      throw new DataGovernanceError(
        'COMMAND_EXECUTOR_UNAVAILABLE',
        'CommandExecutor is required to audit Tier-2 agent write approval updates',
        500,
      )
    }

    const catalogById = new Map(listHisOperations().map(operation => [operation.id, operation]))
    const normalizedPatchEntries: Array<readonly [string, AgentWriteApprovalMode]> = []
    for (const [operationId, mode] of Object.entries(input.operations)) {
      const operation = catalogById.get(operationId)
      if (operation === undefined || !isTier2ProposableOperation(operation)) {
        throw new DataGovernanceError(
          'OPERATION_NOT_PROPOSABLE',
          `Operation ${operationId} is not a configurable Tier-2 proposable operation`,
          403,
        )
      }
      normalizedPatchEntries.push([operationId, mode])
    }

    let wroteProfile = false
    let hadExistingFile = false
    let previousDiskProfile: RuntimeAssemblyProfile | undefined

    try {
      return this.#commands.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: agentWriteApprovalReadResponseSchema,
        expectedVersions: {},
        idempotencyScope: 'workspace',
        idempotencyKey,
        input,
        operation: 'agent-write-approval.update',
      }, (tx) => {
        const currentDesired = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
        if (currentDesired.updatedAt !== input.expectedAssemblyVersion) {
          throw new DataGovernanceError(
            'ASSEMBLY_VERSION_CONFLICT',
            '装配配置版本已变化，请刷新第 ② 档审批设置后再保存',
            409,
            {
              currentVersion: currentDesired.updatedAt,
              expectedVersion: input.expectedAssemblyVersion,
            },
          )
        }

        hadExistingFile = this.#adapter.assemblyStore.exists()
        previousDiskProfile = hadExistingFile ? currentDesired : undefined
        const nowIso = this.#now().toISOString()

        const mergedEntries = new Map<string, AgentWriteApprovalMode>(
          Object.entries(currentDesired.agentWriteApproval?.operations ?? {}),
        )
        for (const [operationId, mode] of normalizedPatchEntries) {
          mergedEntries.set(operationId, mode)
        }
        const sortedOperations: Record<string, AgentWriteApprovalMode> = {}
        for (const [operationId, mode] of [...mergedEntries.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
          sortedOperations[operationId] = mode
        }

        const nextAgentWriteApproval = { operations: sortedOperations }
        const nextProfile: RuntimeAssemblyProfile = {
          ...currentDesired,
          schemaVersion: 2,
          worldMode: this.#activeBootProfile.worldMode,
          agentWriteApproval: nextAgentWriteApproval,
          updatedAt: nowIso,
        }

        const saved = this.#adapter.assemblyStore.write(nextProfile)
        wroteProfile = true
        tx.onCommit(() => {
          this.#activeBootProfile = {
            ...this.#activeBootProfile,
            agentWriteApproval: nextAgentWriteApproval,
            updatedAt: saved.updatedAt,
          }
        })

        return {
          data: this.#buildAgentWriteApprovalReadResponse(saved),
          effects: [{
            kind: 'updated' as const,
            reference: 'RuntimeAssembly/agent-write-approval',
            versionId: saved.updatedAt,
          }],
        }
      })
    } catch (error) {
      if (wroteProfile) {
        try {
          if (previousDiskProfile !== undefined) {
            this.#adapter.assemblyStore.write(previousDiskProfile)
          } else if (!hadExistingFile) {
            this.#adapter.assemblyStore.removeIfExists()
          }
        } catch {
          // Preserve original error.
        }
      }
      throw error
    }
  }

  getDeploymentPolicy(): DeploymentPolicyResponse {
    const desired = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
    return deploymentPolicyResponseSchema.parse({
      worldMode: this.#activeBootProfile.worldMode,
      policy: this.#deploymentPolicy.getPolicy(),
      isCustom: desired.deploymentPolicy !== undefined,
      updatedAt: desired.updatedAt,
    })
  }

  updateDeploymentPolicy(
    actor: ActorContext,
    input: UpdateDeploymentPolicyRequest,
    idempotencyKey: string,
  ): UpdateDeploymentPolicyResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can update deployment policy',
        403,
      )
    }
    if (resolveActorKind(actor) !== 'human') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Deployment policy updates are restricted to human administrators',
        403,
      )
    }
    if (this.#commands === undefined) {
      throw new DataGovernanceError(
        'COMMAND_EXECUTOR_UNAVAILABLE',
        'CommandExecutor is required to audit deployment policy updates',
        500,
      )
    }

    let wroteProfile = false
    let hadExistingFile = false
    let previousDiskProfile: RuntimeAssemblyProfile | undefined

    try {
      return this.#commands.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: deploymentPolicyResponseSchema,
        expectedVersions: {},
        idempotencyScope: 'workspace',
        idempotencyKey,
        input,
        operation: 'admin.deployment-policy.update',
      }, (tx) => {
        const currentDesired = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
        const previousPolicy = this.#deploymentPolicy.getPolicy()
        hadExistingFile = this.#adapter.assemblyStore.exists()
        previousDiskProfile = hadExistingFile ? currentDesired : undefined
        const nowIso = this.#now().toISOString()

        const mergedPolicy: DeploymentPolicy = resolveDeploymentPolicy(
          {
            externalLlm: input.externalLlm ?? previousPolicy.externalLlm,
            cloudAndBrowserVoice: input.cloudAndBrowserVoice ?? previousPolicy.cloudAndBrowserVoice,
            remoteDistribution: input.remoteDistribution ?? previousPolicy.remoteDistribution,
            localFileExport: input.localFileExport ?? previousPolicy.localFileExport,
            localFileExportAllowedRoles: input.localFileExportAllowedRoles ?? previousPolicy.localFileExportAllowedRoles,
            pluginWriteBusinessDb: input.pluginWriteBusinessDb ?? previousPolicy.pluginWriteBusinessDb,
            byokModelKeys: input.byokModelKeys ?? previousPolicy.byokModelKeys,
            localCliCredentials: input.localCliCredentials ?? previousPolicy.localCliCredentials,
            externalAgentGrants: input.externalAgentGrants ?? previousPolicy.externalAgentGrants,
            patientDocuments: input.patientDocuments ?? previousPolicy.patientDocuments,
          },
          this.#activeBootProfile.worldMode,
          { isDevelopmentMode: this.#deploymentPolicy.isDevelopmentMode },
        )

        const nextProfile: RuntimeAssemblyProfile = {
          ...currentDesired,
          schemaVersion: 2,
          worldMode: this.#activeBootProfile.worldMode,
          deploymentPolicy: mergedPolicy,
          updatedAt: nowIso,
        }

        const saved = this.#adapter.assemblyStore.write(nextProfile)
        wroteProfile = true
        tx.onCommit(() => {
          this.#activeBootProfile = {
            ...this.#activeBootProfile,
            deploymentPolicy: mergedPolicy,
            updatedAt: saved.updatedAt,
          }
          this.#deploymentPolicy.setPolicy(mergedPolicy)
        })
        return {
          data: {
            worldMode: this.#activeBootProfile.worldMode,
            policy: mergedPolicy,
            isCustom: true,
            updatedAt: saved.updatedAt,
          },
          effects: [{
            kind: 'updated' as const,
            reference: 'RuntimeAssembly/deployment-policy',
            versionId: saved.updatedAt,
          }],
        }
      })
    } catch (error) {
      if (wroteProfile) {
        try {
          if (previousDiskProfile !== undefined) {
            this.#adapter.assemblyStore.write(previousDiskProfile)
          } else if (!hadExistingFile) {
            this.#adapter.assemblyStore.removeIfExists()
          }
        } catch {
          // Preserve original error.
        }
      }
      throw error
    }
  }

  #assertAssessmentWorkspaceMatches(
    existing: IntegrationAssessmentDocument | undefined,
    actorWorkspaceId: string,
  ): void {
    if (existing !== undefined && existing.workspaceId !== actorWorkspaceId) {
      throw new DataGovernanceError(
        'INTEGRATION_ASSESSMENT_WORKSPACE_MISMATCH',
        `接入评估清单文件归属工作区 "${existing.workspaceId}" 与当前工作区 "${actorWorkspaceId}" 不一致，已拒绝读写`,
        409,
        {
          documentWorkspaceId: existing.workspaceId,
          actorWorkspaceId,
        },
      )
    }
  }

  #withAssessmentDocumentCompensation<T>(
    work: (storeTx: {
      readonly readExisting: () => IntegrationAssessmentDocument | undefined
      readonly writeDocument: (document: IntegrationAssessmentDocument) => void
    }) => T,
  ): T {
    let wroteDocument = false
    let hadExistingFile = false
    let previousDocument: IntegrationAssessmentDocument | undefined

    try {
      return work({
        readExisting: () => {
          hadExistingFile = this.#adapter.integrationAssessmentStore.exists()
          const existingDoc = hadExistingFile ? this.#adapter.integrationAssessmentStore.read() : undefined
          previousDocument = existingDoc
          return existingDoc
        },
        writeDocument: (document) => {
          this.#adapter.integrationAssessmentStore.write(document)
          wroteDocument = true
        },
      })
    } catch (error) {
      if (wroteDocument) {
        try {
          if (previousDocument !== undefined) {
            this.#adapter.integrationAssessmentStore.write(previousDocument)
          } else if (!hadExistingFile) {
            this.#adapter.integrationAssessmentStore.removeIfExists()
          }
        } catch {
          // 补偿失败时保留原始异常。
        }
      }
      throw error
    }
  }

  getIntegrationAssessment(actor: ActorContext): IntegrationAssessmentStateResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can read the hospital integration assessment checklist',
        403,
      )
    }
    const existing = this.#adapter.integrationAssessmentStore.read()
    this.#assertAssessmentWorkspaceMatches(existing, actor.workspaceId)
    const draft = existing?.draft ?? null
    const confirmed = existing?.confirmed ?? null
    const hasUnconfirmedDraftChanges = draft !== null
      && (confirmed === null || draft.draftRevision > confirmed.basedOnDraftRevision)
    return integrationAssessmentStateResponseSchema.parse({
      workspaceId: actor.workspaceId,
      worldMode: this.#activeBootProfile.worldMode,
      draft,
      confirmed,
      hasUnconfirmedDraftChanges,
      allowedProbeEndpoints: this.#integrationProber.listAllowedEndpoints(),
    })
  }

  proposeIntegrationAssessment(
    actor: ActorContext,
    input: ProposeIntegrationAssessmentInput,
    idempotencyKey: string,
  ): ProposeIntegrationAssessmentResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can propose updates to the integration assessment checklist',
        403,
      )
    }
    const actorKind = resolveActorKind(actor)
    if (actorKind !== 'human' && actorKind !== 'agent') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Integration assessment proposals require a human or authorized agent identity',
        403,
      )
    }
    if (this.#commands === undefined) {
      throw new DataGovernanceError(
        'COMMAND_EXECUTOR_UNAVAILABLE',
        'CommandExecutor is required to audit integration assessment proposals',
        500,
      )
    }

    return this.#withAssessmentDocumentCompensation(({ readExisting, writeDocument }) => (
      this.#commands!.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: proposeIntegrationAssessmentDataSchema,
        expectedVersions: {},
        idempotencyScope: 'workspace',
        idempotencyKey,
        input,
        operation: 'admin.integration-assessment.propose',
      }, () => {
        const existingDoc = readExisting()
        this.#assertAssessmentWorkspaceMatches(existingDoc, actor.workspaceId)

        const currentDraftRevision = existingDoc?.draft?.draftRevision ?? 0
        if (input.expectedDraftRevision !== undefined && input.expectedDraftRevision !== currentDraftRevision) {
          throw new DataGovernanceError(
            'INTEGRATION_ASSESSMENT_DRAFT_CONFLICT',
            `接入评估清单草稿修订号不匹配：预期 ${input.expectedDraftRevision}，当前为 ${currentDraftRevision}`,
            409,
            {
              expectedDraftRevision: input.expectedDraftRevision,
              currentDraftRevision,
            },
          )
        }

        const baseChecklist = existingDoc?.draft?.checklist
          ?? existingDoc?.confirmed?.checklist
          ?? createDefaultIntegrationAssessmentChecklist({
            capabilityScope: this.#activeBootProfile.capabilityScope,
          })

        const patchByPort = new Map(
          (input.ports ?? []).map(patch => [patch.portKey, patch] as const),
        )
        const mergedPorts: PortIntegrationAssessment[] = baseChecklist.ports.map((existingPort) => {
          const patch = patchByPort.get(existingPort.portKey)
          if (patch === undefined) return existingPort
          return {
            ...existingPort,
            ...(patch.accessLevel === undefined ? {} : { accessLevel: patch.accessLevel }),
            ...(patch.counterpartySystem === undefined ? {} : { counterpartySystem: patch.counterpartySystem }),
            ...(patch.supportsIdBackfill === undefined ? {} : { supportsIdBackfill: patch.supportsIdBackfill }),
            ...(patch.expectedLatencyMs === undefined ? {} : { expectedLatencyMs: patch.expectedLatencyMs }),
            ...(patch.expectedPeakLoad === undefined ? {} : { expectedPeakLoad: patch.expectedPeakLoad }),
            ...(patch.protocolAdaptation === undefined ? {} : { protocolAdaptation: patch.protocolAdaptation }),
            ...(patch.readOnlyEndpointId === undefined ? {} : { readOnlyEndpointId: patch.readOnlyEndpointId }),
            ...(patch.notesZh === undefined ? {} : { notesZh: patch.notesZh }),
          }
        })

        const mergedChecklist = integrationAssessmentChecklistSchema.parse({
          ...baseChecklist,
          schemaVersion: INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
          ...(input.hospitalId === undefined ? {} : { hospitalId: input.hospitalId }),
          ...(input.hospitalNameZh === undefined ? {} : { hospitalNameZh: input.hospitalNameZh }),
          ...(input.pilotScope === undefined ? {} : { pilotScope: input.pilotScope }),
          ...(input.capabilityScope === undefined ? {} : { capabilityScope: input.capabilityScope }),
          ...(input.targetGoLiveQuarter === undefined ? {} : { targetGoLiveQuarter: input.targetGoLiveQuarter }),
          ...(input.summaryNotesZh === undefined ? {} : { summaryNotesZh: input.summaryNotesZh }),
          ...(input.clockSync === undefined ? {} : { clockSync: input.clockSync }),
          ...(input.launchSignature === undefined ? {} : { launchSignature: input.launchSignature }),
          ...(input.protocolAdaptationOverview === undefined
            ? {}
            : { protocolAdaptationOverview: input.protocolAdaptationOverview }),
          ports: mergedPorts,
        })

        const nowIso = this.#now().toISOString()
        const nextDraftRevision = currentDraftRevision + 1
        const nextDraft: IntegrationAssessmentDraftRecord = {
          draftRevision: nextDraftRevision,
          status: 'draft',
          checklist: mergedChecklist,
          probeResults: existingDoc?.draft?.probeResults ?? [],
          proposedByActorId: actor.actorId,
          proposedByActorKind: actorKind,
          sourceKind: actorKind === 'agent' ? 'agent-proposal' : 'manual',
          ...(input.proposalNoteZh === undefined ? {} : { proposalNoteZh: input.proposalNoteZh }),
          updatedAt: nowIso,
        }
        const existingConfirmed = existingDoc?.confirmed ?? null

        writeDocument({
          schemaVersion: INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
          workspaceId: actor.workspaceId,
          draft: nextDraft,
          confirmed: existingConfirmed,
          updatedAt: nowIso,
        })

        return {
          data: {
            workspaceId: actor.workspaceId,
            worldMode: this.#activeBootProfile.worldMode,
            draft: nextDraft,
            confirmed: existingConfirmed,
            hasUnconfirmedDraftChanges: true,
          },
          effects: [{
            kind: existingDoc?.draft === null || existingDoc === undefined ? 'created' as const : 'updated' as const,
            reference: 'IntegrationAssessment/draft',
            versionId: String(nextDraftRevision),
          }],
        }
      })
    ))
  }

  confirmIntegrationAssessment(
    actor: ActorContext,
    input: ConfirmIntegrationAssessmentInput,
    idempotencyKey: string,
  ): ConfirmIntegrationAssessmentResponse {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can confirm the hospital integration assessment checklist',
        403,
      )
    }
    if (resolveActorKind(actor) !== 'human') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Confirming the hospital integration assessment checklist is restricted to human administrators',
        403,
      )
    }
    if (this.#commands === undefined) {
      throw new DataGovernanceError(
        'COMMAND_EXECUTOR_UNAVAILABLE',
        'CommandExecutor is required to audit integration assessment confirmation',
        500,
      )
    }

    return this.#withAssessmentDocumentCompensation(({ readExisting, writeDocument }) => (
      this.#commands!.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: confirmIntegrationAssessmentDataSchema,
        expectedVersions: {},
        idempotencyScope: 'workspace',
        idempotencyKey,
        input,
        operation: 'admin.integration-assessment.confirm',
      }, () => {
        const existingDoc = readExisting()
        this.#assertAssessmentWorkspaceMatches(existingDoc, actor.workspaceId)

        if (existingDoc === undefined || existingDoc.draft === null) {
          throw new DataGovernanceError(
            'INTEGRATION_ASSESSMENT_DRAFT_NOT_FOUND',
            '当前工作区尚无待确认的接入评估清单草稿，请先起草或探测后再确认',
            409,
          )
        }
        if (existingDoc.draft.draftRevision !== input.expectedDraftRevision) {
          throw new DataGovernanceError(
            'INTEGRATION_ASSESSMENT_DRAFT_CONFLICT',
            `接入评估清单草稿修订号不匹配：预期 ${input.expectedDraftRevision}，当前为 ${existingDoc.draft.draftRevision}`,
            409,
            {
              expectedDraftRevision: input.expectedDraftRevision,
              currentDraftRevision: existingDoc.draft.draftRevision,
            },
          )
        }

        const validatedChecklist = integrationAssessmentChecklistSchema.parse(existingDoc.draft.checklist)
        const nowIso = this.#now().toISOString()
        const nextConfirmedVersion = (existingDoc.confirmed?.confirmedVersion ?? 0) + 1
        const nextConfirmed: IntegrationAssessmentConfirmedRecord = {
          confirmedVersion: nextConfirmedVersion,
          status: 'confirmed',
          basedOnDraftRevision: existingDoc.draft.draftRevision,
          checklist: validatedChecklist,
          confirmedByActorId: actor.actorId,
          ...(input.confirmationNoteZh === undefined ? {} : { confirmationNoteZh: input.confirmationNoteZh }),
          confirmedAt: nowIso,
        }

        writeDocument({
          schemaVersion: INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
          workspaceId: actor.workspaceId,
          draft: existingDoc.draft,
          confirmed: nextConfirmed,
          updatedAt: nowIso,
        })

        return {
          data: {
            workspaceId: actor.workspaceId,
            worldMode: this.#activeBootProfile.worldMode,
            draft: existingDoc.draft,
            confirmed: nextConfirmed,
            hasUnconfirmedDraftChanges: false,
          },
          effects: [{
            kind: existingDoc.confirmed === null ? 'created' as const : 'updated' as const,
            reference: 'IntegrationAssessment/confirmed',
            versionId: String(nextConfirmedVersion),
          }],
        }
      })
    ))
  }

  async probeIntegrationEndpoint(
    actor: ActorContext,
    input: ProbeIntegrationEndpointInput,
    idempotencyKey: string,
  ): Promise<ProbeIntegrationEndpointResponse> {
    if (actor.roleCode !== 'administrator') {
      throw new DataGovernanceError(
        'ROLE_NOT_ALLOWED',
        'Only an administrator can execute read-only integration endpoint probes',
        403,
      )
    }
    const actorKind = resolveActorKind(actor)
    if (actorKind !== 'human' && actorKind !== 'agent') {
      throw new DataGovernanceError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Read-only integration endpoint probes require a human or authorized agent identity',
        403,
      )
    }
    if (this.#commands === undefined) {
      throw new DataGovernanceError(
        'COMMAND_EXECUTOR_UNAVAILABLE',
        'CommandExecutor is required to audit integration endpoint probes',
        500,
      )
    }

    // 1. 幂等重放优先：同一幂等键且入参一致时直接返回已持久回执，避免重复探测远端或受后续配置变更影响
    const replayed = this.#commands.replayIfExists({
      context: actor,
      dataSchema: probeIntegrationEndpointDataSchema,
      expectedVersions: {},
      idempotencyScope: 'workspace',
      idempotencyKey,
      input,
      operation: 'admin.integration-assessment.probe',
    })
    if (replayed !== null) {
      return replayed
    }

    // 2. 端点白名单、SSRF 与部署策略预检（拒绝时不发网络请求、不改草稿）
    this.#integrationProber.resolveAndAuthorizeTarget(input)

    // 3. 核对归属工作区与预期草稿修订号，避免无效网络请求与跨工作区串写
    const existingPrecheck = this.#adapter.integrationAssessmentStore.read()
    this.#assertAssessmentWorkspaceMatches(existingPrecheck, actor.workspaceId)
    if (input.expectedDraftRevision !== undefined) {
      const currentDraftRevision = existingPrecheck?.draft?.draftRevision ?? 0
      if (input.expectedDraftRevision !== currentDraftRevision) {
        throw new DataGovernanceError(
          'INTEGRATION_ASSESSMENT_DRAFT_CONFLICT',
          `接入评估清单草稿修订号不匹配：预期 ${input.expectedDraftRevision}，当前为 ${currentDraftRevision}`,
          409,
          {
            expectedDraftRevision: input.expectedDraftRevision,
            currentDraftRevision,
          },
        )
      }
    }

    // 4. 发起受控只读 GET/HEAD 探测（若重定向跳出白名单/SSRF/策略关闭，抛出 403 且不改草稿）
    const probeResult = await this.#integrationProber.probe({
      request: input,
      actorId: actor.actorId,
      actorKind,
    })

    // 5. 将结构化只读探测摘要原子写入评估清单草稿并落审计/回执（绝不修改已确认正式清单）
    return this.#withAssessmentDocumentCompensation(({ readExisting, writeDocument }) => (
      this.#commands!.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: probeIntegrationEndpointDataSchema,
        expectedVersions: {},
        idempotencyScope: 'workspace',
        idempotencyKey,
        input,
        operation: 'admin.integration-assessment.probe',
      }, () => {
        const existingDoc = readExisting()
        this.#assertAssessmentWorkspaceMatches(existingDoc, actor.workspaceId)

        const currentDraftRevision = existingDoc?.draft?.draftRevision ?? 0
        if (input.expectedDraftRevision !== undefined && input.expectedDraftRevision !== currentDraftRevision) {
          throw new DataGovernanceError(
            'INTEGRATION_ASSESSMENT_DRAFT_CONFLICT',
            `接入评估清单草稿修订号不匹配：预期 ${input.expectedDraftRevision}，当前为 ${currentDraftRevision}`,
            409,
            {
              expectedDraftRevision: input.expectedDraftRevision,
              currentDraftRevision,
            },
          )
        }

        const baseChecklist = existingDoc?.draft?.checklist
          ?? existingDoc?.confirmed?.checklist
          ?? createDefaultIntegrationAssessmentChecklist({
            capabilityScope: this.#activeBootProfile.capabilityScope,
          })

        const updatedPorts: PortIntegrationAssessment[] = baseChecklist.ports.map((port) => {
          if (input.portKey === undefined || port.portKey !== input.portKey) return port
          return {
            ...port,
            readOnlyEndpointId: probeResult.endpointId,
            lastProbeResult: probeResult,
          }
        })

        const nextChecklist = integrationAssessmentChecklistSchema.parse({
          ...baseChecklist,
          ports: updatedPorts,
        })
        const nextProbeResults = [...(existingDoc?.draft?.probeResults ?? []), probeResult].slice(-50)
        const nowIso = this.#now().toISOString()
        const nextDraftRevision = currentDraftRevision + 1
        const nextDraft: IntegrationAssessmentDraftRecord = {
          draftRevision: nextDraftRevision,
          status: 'draft',
          checklist: nextChecklist,
          probeResults: nextProbeResults,
          proposedByActorId: actor.actorId,
          proposedByActorKind: actorKind,
          sourceKind: 'probe-assisted',
          ...(existingDoc?.draft?.proposalNoteZh === undefined
            ? {}
            : { proposalNoteZh: existingDoc.draft.proposalNoteZh }),
          updatedAt: nowIso,
        }
        const existingConfirmed = existingDoc?.confirmed ?? null

        writeDocument({
          schemaVersion: INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
          workspaceId: actor.workspaceId,
          draft: nextDraft,
          confirmed: existingConfirmed,
          updatedAt: nowIso,
        })

        return {
          data: {
            workspaceId: actor.workspaceId,
            worldMode: this.#activeBootProfile.worldMode,
            probe: probeResult,
            draft: nextDraft,
            confirmed: existingConfirmed,
            hasUnconfirmedDraftChanges: true,
          },
          effects: [{
            kind: existingDoc?.draft === null || existingDoc === undefined ? 'created' as const : 'updated' as const,
            reference: 'IntegrationAssessment/draft',
            versionId: String(nextDraftRevision),
          }],
        }
      })
    ))
  }

  updateAssemblyProfile(actorId: string, input: AssemblyProfileUpdateRequest): AssemblyProfileUpdateResult {
    const currentDesired = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
    const lockedWorldMode = this.#activeBootProfile.worldMode
    if (input.worldMode !== undefined && input.worldMode !== lockedWorldMode) {
      throw new DataGovernanceError(
        'WORLD_MODE_IMMUTABLE',
        `Runtime worldMode is locked to "${lockedWorldMode}" and cannot be changed to "${input.worldMode}"`,
        409,
        {
          currentWorldMode: lockedWorldMode,
          requestedWorldMode: input.worldMode,
        },
      )
    }
    if (currentDesired.worldMode !== lockedWorldMode) {
      throw new DataGovernanceError(
        'WORLD_MODE_IMMUTABLE',
        `Persisted assembly profile worldMode "${currentDesired.worldMode}" does not match locked runtime worldMode "${lockedWorldMode}"`,
        409,
        {
          currentWorldMode: lockedWorldMode,
          persistedWorldMode: currentDesired.worldMode,
        },
      )
    }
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

    // Enforce the truthful runtime toggle contract:
    // - `specialist-lite` only mandates L1 `core` modules (domain modules are slice-selectable).
    // - `full-hospital` mandates L1 `core` modules plus `domain` modules enabled in the default preset
    //   (opt-in domain modules not yet added to default presets remain selectable without blocking profile updates).
    const isSpecialistLite = currentDesired.capabilityScope === 'specialist-lite'
    const fullHospitalDefaultSet = new Set<ClinMeshModuleId>(DEFAULT_ENABLED_MODULE_IDS)
    const missingRequiredModules = CANONICAL_MODULE_CATALOG.filter(
      entry => (
        isSpecialistLite
          ? entry.tier === 'core'
          : (entry.tier === 'core' || (entry.tier === 'domain' && fullHospitalDefaultSet.has(entry.id)))
      ) && !nextEnabledSet.has(entry.id),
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

    // Reject enabling optional plugins whose module directory is not installed on disk.
    const missingOptionalPlugins = CANONICAL_MODULE_CATALOG.filter(
      entry => entry.tier === 'optional' && nextEnabledSet.has(entry.id) && !this.#isPluginInstalled(entry.id),
    )
    if (missingOptionalPlugins.length > 0) {
      const firstMissing = missingOptionalPlugins[0]!
      throw new DataGovernanceError(
        'PLUGIN_NOT_INSTALLED',
        `Optional plugin "${firstMissing.id}" is not installed on this server and cannot be enabled`,
        400,
        {
          targetId: firstMissing.id,
          missingPlugins: missingOptionalPlugins.map(entry => entry.id),
        },
      )
    }

    // 校验待开启插件所需的部署策略前提（例如 collaboration-canvas 需允许 plugin-write-business-db）。
    const currentDesiredSet = new Set<ClinMeshModuleId>(currentDesired.enabledModules)
    for (const entry of CLINMESH_MODULE_CATALOG) {
      if (
        entry.requiredDeploymentPolicies !== undefined
        && nextEnabledSet.has(entry.id)
        && !currentDesiredSet.has(entry.id)
      ) {
        for (const policyKey of entry.requiredDeploymentPolicies) {
          this.#deploymentPolicy.assertAllowed(policyKey, { detail: entry.id })
        }
      }
    }

    // Validate complete enabled topology DAG and world compatibility.
    try {
      validateAndSortModules(CANONICAL_MODULE_DEFINITIONS, nextEnabledModules, {
        worldMode: lockedWorldMode,
      })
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
          .listActivePacks({ scope: this.#defaultWorkspaceScope, packKind })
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
            this.#defaultWorkspaceScope,
            packKind,
            parsed.packId,
          )
          const catalogMatches = existingActive !== undefined && existingActive.version === parsed.version
          if (!prevSet.has(ref) || !catalogMatches) {
            plannedCatalogSwitches.push({ packKind, ...parsed })
          }
        }

        const currentActives = this.#adapter.catalog.listActivePacks({
          scope: this.#defaultWorkspaceScope,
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
      schemaVersion: 2,
      worldMode: lockedWorldMode,
      capabilityScope: currentDesired.capabilityScope,
      ...(currentDesired.preset === undefined ? {} : { preset: currentDesired.preset }),
      enabledModules: nextEnabledModules,
      paymentGatePolicy: currentDesired.paymentGatePolicy,
      capabilityBindings: currentDesired.capabilityBindings,
      ...(currentDesired.deploymentPolicy === undefined ? {} : { deploymentPolicy: currentDesired.deploymentPolicy }),
      ...(currentDesired.agentWriteApproval === undefined ? {} : { agentWriteApproval: currentDesired.agentWriteApproval }),
      activatedPacks: nextActivatedPacks,
      ...(currentDesired.lastKnownGood === undefined ? {} : { lastKnownGood: currentDesired.lastKnownGood }),
      ...(currentDesired.lastBootRollback === undefined ? {} : { lastBootRollback: currentDesired.lastBootRollback }),
      updatedAt: this.#now().toISOString(),
    }

    const saved = this.#runAtomicCatalogAndAssemblyUpdate((writeProfile) => {
      // Reconcile removed/cleared packs before applying new activations so catalog never retains stale active rows.
      for (const target of plannedCatalogDeactivations) {
        this.#adapter.catalog.deactivatePack({
          scope: this.#defaultWorkspaceScope,
          packKind: target.packKind,
          ...(target.packId === undefined ? {} : { packId: target.packId }),
        })
      }

      // Apply synchronized catalog pack switches so hot-applicable changes take effect on the next Epoch.
      for (const target of plannedCatalogSwitches) {
        if (target.packKind === 'case-pack' || target.packKind === 'dataset-package') {
          this.#adapter.catalog.activatePack({
            scope: this.#defaultWorkspaceScope,
            packKind: target.packKind,
            packId: target.packId,
            version: target.version,
            activatedBy: actorId,
            notes: 'Synchronized from Runtime Assembly Profile update (applies on next Epoch)',
          })
        } else {
          this.#adapter.catalog.switchPack({
            scope: this.#defaultWorkspaceScope,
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
    const desiredProfile = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
    await this.#onSupervisedRestart({
      requestedBy: actorId,
      profile: desiredProfile,
    })
    return {
      accepted: true,
      mode: 'supervised',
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
    const current = this.#adapter.assemblyStore.read() ?? this.#activeBootProfile
    writeProfile({
      ...current,
      worldMode: this.#activeBootProfile.worldMode,
      activatedPacks: updateActivatedPackSlot(current.activatedPacks, packKind, packId, version),
      updatedAt: this.#now().toISOString(),
    })
  }

  close(): void {
    void this.#integrationProber.close()
    this.#adapter.close()
  }
}
