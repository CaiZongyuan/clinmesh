import {
  artifactRemoteConfigSchema,
  clinMeshAssetManifestSchema,
  clinMeshPackManifestSchema,
  packKindSchema,
  remoteVisibilitySchema,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
  type PackKind,
} from '@clinmesh/contracts/data-foundation'
import {
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  CONTRACT_MODULE_IDS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  assemblyPresetIdSchema,
  capabilityAccessLevelSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityDeploymentPolicyItemSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityPluginStatusSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  capabilitySyncStatusSchema,
  createDefaultDeploymentPolicy,
  demoProfileIdSchema,
  deploymentPolicyKeySchema,
  deploymentPolicyResponseSchema,
  deploymentPolicySchema,
  launchSignatureModeSchema,
  paymentGatePolicySchema,
  resolveDeploymentPolicy,
  updateDeploymentPolicyRequestSchema,
  updateDeploymentPolicyResponseSchema,
  worldModeSchema,
  type AssemblyPresetId,
  type CapabilityAccessLevel,
  type CapabilityBinding,
  type CapabilityBindings,
  type CapabilityDeploymentPolicyItem,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type CapabilitySyncStatus,
  type DemoProfileId,
  type DeploymentPolicy,
  type DeploymentPolicyKey,
  type DeploymentPolicyResponse,
  type LaunchSignatureMode,
  type PaymentGatePolicy,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
  type WorldMode,
} from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'

export const clinMeshModuleIdSchema = z.enum(CONTRACT_MODULE_IDS)

export type ClinMeshModuleId = z.infer<typeof clinMeshModuleIdSchema>

export const moduleTierSchema = z.enum(['core', 'domain', 'optional'])
export type ModuleTier = z.infer<typeof moduleTierSchema>

export const moduleLayerSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
])

export const canonicalModuleDescriptorSchema = z.object({
  id: clinMeshModuleIdSchema,
  layer: moduleLayerSchema,
  tier: moduleTierSchema,
  dependsOn: z.array(clinMeshModuleIdSchema),
  implementedInModuleHost: z.boolean(),
  summary: z.string(),
})

export const assemblyModuleStatusSchema = canonicalModuleDescriptorSchema.extend({
  requiredBy: z.array(clinMeshModuleIdSchema),
  booted: z.boolean(),
  enabled: z.boolean(),
  installed: z.boolean().optional(),
  pendingRestart: z.boolean(),
})

export type AssemblyModuleStatus = z.infer<typeof assemblyModuleStatusSchema>

export const activatedPacksSchema = z.object({
  environmentBundle: z.string().optional(),
  hospitalConfig: z.string().optional(),
  reference: z.string().optional(),
  knowledge: z.string().optional(),
  casePacks: z.array(z.string()).optional(),
  datasetPackages: z.array(z.string()).optional(),
})

export const lastKnownGoodSnapshotSchema = z.object({
  enabledModules: z.array(clinMeshModuleIdSchema),
  verifiedAt: z.string(),
})

export const bootRollbackRecordSchema = z.object({
  failedModuleId: clinMeshModuleIdSchema,
  reason: z.string(),
  rolledBackAt: z.string(),
  attemptedModules: z.array(clinMeshModuleIdSchema),
})

export {
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  CONTRACT_MODULE_IDS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  assemblyPresetIdSchema,
  capabilityAccessLevelSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityDeploymentPolicyItemSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityPluginStatusSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  capabilitySyncStatusSchema,
  createDefaultDeploymentPolicy,
  demoProfileIdSchema,
  deploymentPolicyKeySchema,
  deploymentPolicyResponseSchema,
  deploymentPolicySchema,
  launchSignatureModeSchema,
  paymentGatePolicySchema,
  resolveDeploymentPolicy,
  updateDeploymentPolicyRequestSchema,
  updateDeploymentPolicyResponseSchema,
  worldModeSchema,
  type AssemblyPresetId,
  type CapabilityAccessLevel,
  type CapabilityBinding,
  type CapabilityBindings,
  type CapabilityDeploymentPolicyItem,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type CapabilitySyncStatus,
  type DemoProfileId,
  type DeploymentPolicy,
  type DeploymentPolicyKey,
  type DeploymentPolicyResponse,
  type LaunchSignatureMode,
  type PaymentGatePolicy,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
  type WorldMode,
}

export const runtimeAssemblyProfileV2Schema = z.object({
  schemaVersion: z.literal(2),
  worldMode: worldModeSchema,
  capabilityScope: capabilityScopeSchema,
  preset: assemblyPresetIdSchema.optional(),
  demoProfile: demoProfileIdSchema.optional(),
  enabledModules: z.array(clinMeshModuleIdSchema),
  paymentGatePolicy: paymentGatePolicySchema.default('required'),
  capabilityBindings: capabilityBindingsSchema,
  deploymentPolicy: deploymentPolicySchema.optional(),
  activatedPacks: activatedPacksSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  updatedAt: z.string(),
})

export const runtimeAssemblyProfileSchema = runtimeAssemblyProfileV2Schema

export type RuntimeAssemblyProfile = z.infer<typeof runtimeAssemblyProfileSchema>

export const packChangeSchema = z.object({
  slot: z.enum([
    'environmentBundle',
    'hospitalConfig',
    'reference',
    'knowledge',
    'casePacks',
    'datasetPackages',
  ]),
  previous: z.union([z.string(), z.array(z.string())]).optional(),
  next: z.union([z.string(), z.array(z.string())]).optional(),
})

export const assemblyChangeDiffSchema = z.object({
  hasChanges: z.boolean(),
  requiresRestart: z.boolean(),
  hotApplicableOnNewEpoch: z.boolean(),
  addedModules: z.array(clinMeshModuleIdSchema),
  removedModules: z.array(clinMeshModuleIdSchema),
  packChanges: z.array(packChangeSchema),
})

export const assemblyProfileViewSchema = z.object({
  activeModules: z.array(clinMeshModuleIdSchema),
  bootedModuleHostModules: z.array(clinMeshModuleIdSchema),
  desiredProfile: runtimeAssemblyProfileSchema,
  capabilityMatrix: z.array(capabilityMatrixItemSchema).length(CAPABILITY_PORT_KEYS.length),
  deploymentPolicy: deploymentPolicySchema.optional(),
  plugins: z.array(capabilityPluginStatusSchema).optional(),
  launchSignature: launchSignatureModeSchema.optional(),
  pendingRestart: z.boolean(),
  restartRequired: z.boolean().optional(),
  diff: assemblyChangeDiffSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  safeMode: z.boolean().optional(),
  safeModeReason: z.string().optional(),
  failedModules: z.array(clinMeshModuleIdSchema).optional(),
  lastKnownGoodModules: z.array(clinMeshModuleIdSchema).optional(),
  supervisedRestartAvailable: z.boolean().optional(),
  modules: z.array(assemblyModuleStatusSchema).optional(),
  availableModules: z.array(canonicalModuleDescriptorSchema),
})

export type AssemblyProfileView = z.infer<typeof assemblyProfileViewSchema>

export const assemblyProfileUpdateResultSchema = z.object({
  requiresRestart: z.boolean(),
  hotApplicableOnNewEpoch: z.boolean(),
  diff: assemblyChangeDiffSchema,
  profile: runtimeAssemblyProfileSchema,
})

export type AssemblyProfileUpdateResult = z.infer<typeof assemblyProfileUpdateResultSchema>

export const assemblyRestartResultSchema = z.discriminatedUnion('mode', [
  z.object({
    accepted: z.literal(true),
    mode: z.literal('supervised'),
  }),
  z.object({
    accepted: z.literal(false),
    mode: z.literal('manual'),
    command: z.string().min(1),
  }),
])

export type AssemblyRestartResult = z.infer<typeof assemblyRestartResultSchema>

export const healthResponseSchema = z.object({
  service: z.string(),
  status: z.string(),
  fhirVersion: z.string(),
})

export const catalogAssetRecordSchema = z.object({
  assetId: z.string(),
  version: z.string(),
  manifest: clinMeshAssetManifestSchema,
  registeredAt: z.string(),
})

export type CatalogAssetRecord = z.infer<typeof catalogAssetRecordSchema>

export const catalogAssetsResponseSchema = z.object({
  items: z.array(catalogAssetRecordSchema),
  total: z.number().int().nonnegative(),
})

export const catalogSyncResponseSchema = z.object({
  registeredCount: z.number().int().nonnegative(),
  assets: z.array(catalogAssetRecordSchema),
  missingRuntimeFiles: z.array(z.string()),
})

export const packActivationStatusSchema = z.enum(['active', 'superseded', 'rolled-back'])

export const catalogPackActivationRecordSchema = z.object({
  activationId: z.number().int(),
  scope: z.string(),
  packKind: packKindSchema,
  packId: z.string(),
  version: z.string(),
  status: packActivationStatusSchema,
  previousVersion: z.string().optional(),
  activatedBy: z.string().optional(),
  activatedAt: z.string(),
  notes: z.string().optional(),
})

export type CatalogPackActivationRecord = z.infer<typeof catalogPackActivationRecordSchema>

export const installedPackRecordSchema = z.object({
  packId: z.string(),
  version: z.string(),
  packKind: packKindSchema,
  installDir: z.string(),
  bundleDir: z.string(),
  payloadDir: z.string(),
  manifest: clinMeshPackManifestSchema,
  registered: z.boolean(),
})

export type InstalledPackRecord = z.infer<typeof installedPackRecordSchema>

export const workspaceDeclarativePackSchema = z.object({
  packId: z.string(),
  version: z.string(),
  packKind: z.literal('hospital-config-pack'),
  contentHash: z.string(),
})

export const packListViewSchema = z.object({
  installed: z.array(installedPackRecordSchema),
  active: z.array(catalogPackActivationRecordSchema),
  workspaceDeclarative: z.array(workspaceDeclarativePackSchema),
})

export type PackListView = z.infer<typeof packListViewSchema>

export const packVerificationReportSchema = z.object({
  packId: z.string(),
  version: z.string(),
  valid: z.boolean(),
  verifiedPayloadFiles: z.number().int().nonnegative(),
  verifiedMediaBlobs: z.number().int().nonnegative(),
  errors: z.array(z.string()),
})

export type PackVerificationReport = z.infer<typeof packVerificationReportSchema>

export const packSwitchResponseSchema = z.object({
  activated: catalogPackActivationRecordSchema,
  supersededPacks: z.array(catalogPackActivationRecordSchema),
  effectiveFor: z.literal('next-epoch'),
})

export const packRollbackResponseSchema = z.object({
  activation: catalogPackActivationRecordSchema,
  effectiveFor: z.literal('next-epoch'),
})

export const redactedRemoteCredentialSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('s3'),
    accessKeyPreview: z.string(),
    hasSecretAccessKey: z.literal(true),
    hasSessionToken: z.boolean(),
  }),
  z.object({
    kind: z.literal('huggingface'),
    tokenPreview: z.string(),
  }),
])

export type RedactedRemoteCredential = z.infer<typeof redactedRemoteCredentialSchema>

export const redactedRemoteViewSchema = z.object({
  remote: artifactRemoteConfigSchema,
  hasCredentials: z.boolean(),
  redactedCredentials: redactedRemoteCredentialSchema.optional(),
})

export type RedactedRemoteView = z.infer<typeof redactedRemoteViewSchema>

export const remotesListResponseSchema = z.object({
  items: z.array(redactedRemoteViewSchema),
  total: z.number().int().nonnegative(),
})

export const remoteDeleteResponseSchema = z.object({
  deleted: z.boolean(),
  remoteId: z.string(),
})

export const remoteTestResultSchema = z.object({
  ok: z.boolean(),
  remoteId: z.string(),
  kind: z.enum(['local', 's3', 'huggingface', 'https-release']),
  visibility: remoteVisibilitySchema,
  packCount: z.number().int().nonnegative().optional(),
  latencyMs: z.number().nonnegative(),
  error: z.string().optional(),
})

export type RemoteTestResult = z.infer<typeof remoteTestResultSchema>

export const discoveredPackRecordSchema = z.object({
  remoteId: z.string(),
  remoteLabel: z.string(),
  remoteKind: z.enum(['local', 's3', 'huggingface', 'https-release']),
  remoteVisibility: remoteVisibilitySchema,
  packId: z.string(),
  version: z.string(),
  packKind: packKindSchema,
  manifestSha256: z.string().optional(),
  createdAt: z.string().optional(),
  installed: z.boolean(),
})

export type DiscoveredPackRecord = z.infer<typeof discoveredPackRecordSchema>

export const remotePacksResponseSchema = z.object({
  items: z.array(discoveredPackRecordSchema),
  total: z.number().int().nonnegative(),
})

export const remotePushResponseSchema = z.object({
  remoteId: z.string(),
  packId: z.string(),
  version: z.string(),
  packKind: z.string(),
  assetId: z.string(),
})

export type RemotePushResponse = z.infer<typeof remotePushResponseSchema>

export type RemoteCredentialInput =
  | {
      readonly kind: 's3'
      readonly accessKeyId: string
      readonly secretAccessKey: string
      readonly sessionToken?: string
    }
  | {
      readonly kind: 'huggingface'
      readonly token: string
    }

export interface RemoteUpsertInput {
  readonly remote: ArtifactRemoteConfig
  readonly credentials?: RemoteCredentialInput
}

export type { ArtifactRemoteConfig, ClinMeshAssetManifest, PackKind }
