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
import { z } from 'zod'

export const clinMeshModuleIdSchema = z.enum([
  'identity',
  'hospital-catalog',
  'data-governance',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'outpatient',
  'inpatient',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
  'lakehouse',
  'agent-mirage',
])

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

export const CAPABILITY_PORT_KEYS = [
  'staff-identity',
  'patient-encounter-feed',
  'service-request-feed',
  'diagnostic-report-feed',
  'critical-alert-status',
  'medication-list',
  'payment-gate-policy',
  'charge-capture',
  'external-clinical-write',
  'external-evidence-source',
  'patient-channel',
] as const

export const capabilityPortKeySchema = z.enum(CAPABILITY_PORT_KEYS)
export type CapabilityPortKey = z.infer<typeof capabilityPortKeySchema>

export const worldModeSchema = z.enum(['sandbox', 'live'])
export type WorldMode = z.infer<typeof worldModeSchema>

export const capabilityScopeSchema = z.enum(['full-hospital', 'specialist-lite'])
export type CapabilityScope = z.infer<typeof capabilityScopeSchema>

export const paymentGatePolicySchema = z.enum(['required', 'external', 'waived'])
export type PaymentGatePolicy = z.infer<typeof paymentGatePolicySchema>

export const capabilityProviderSchema = z.enum(['internal', 'external-adapter', 'unconnected'])
export type CapabilityProvider = z.infer<typeof capabilityProviderSchema>

export const capabilityAccessLevelSchema = z.enum([
  'L0.5-upload',
  'L1-readonly',
  'L2-context-launch',
  'L3-controlled-write',
  'full-internal',
])
export type CapabilityAccessLevel = z.infer<typeof capabilityAccessLevelSchema>

export const capabilityBindingSchema = z.object({
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  sourceLabelZh: z.string(),
})

export type CapabilityBinding = z.infer<typeof capabilityBindingSchema>

export const capabilityBindingsSchema = z.partialRecord(capabilityPortKeySchema, capabilityBindingSchema)

export type CapabilityBindings = z.infer<typeof capabilityBindingsSchema>

export const capabilityMatrixItemSchema = z.object({
  portKey: capabilityPortKeySchema,
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  readOnly: z.boolean(),
  sourceLabelZh: z.string(),
})

export type CapabilityMatrixItem = z.infer<typeof capabilityMatrixItemSchema>

export const capabilityMatrixResponseSchema = z.object({
  items: z.array(capabilityMatrixItemSchema).length(CAPABILITY_PORT_KEYS.length),
})

export type CapabilityMatrixResponse = z.infer<typeof capabilityMatrixResponseSchema>

export const runtimeAssemblyProfileV2Schema = z.object({
  schemaVersion: z.literal(2),
  worldMode: worldModeSchema,
  capabilityScope: capabilityScopeSchema,
  enabledModules: z.array(clinMeshModuleIdSchema),
  paymentGatePolicy: paymentGatePolicySchema.default('required'),
  capabilityBindings: capabilityBindingsSchema,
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
