import {
  artifactRemoteConfigSchema,
  assetCategorySchema,
  dataClassificationSchema,
  packKindSchema,
  safeSingleSegmentIdSchema,
} from '@clinmesh/contracts/data-foundation'
import {
  policyEvaluationRequestSchema,
  updateWorkspacePolicyRequestSchema,
} from '@clinmesh/contracts/data-policy'
import {
  dataSourceKindSchema,
  dataSourceSyncRequestSchema,
  profileAssetRequestSchema,
  upsertDataSourceRequestSchema,
  type DataSourceSyncRequest,
  type ProfileAssetRequest,
  type UpsertDataSourceRequest,
} from '@clinmesh/contracts/data-sources'
import { z } from 'zod'
import {
  CLINMESH_MODULE_IDS,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
} from '../../../kernel/runtime-assembly.ts'

export type DataGovernanceErrorStatus = 400 | 403 | 404 | 409 | 500 | 502 | 503

export class DataGovernanceError extends Error {
  readonly code: string
  readonly status: DataGovernanceErrorStatus
  readonly details?: Record<string, unknown>

  constructor(
    code: string,
    message: string,
    status: DataGovernanceErrorStatus,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'DataGovernanceError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export function assertScopeMutable(scope: string): void {
  if (scope.startsWith('epoch:')) {
    throw new DataGovernanceError(
      'EPOCH_BINDING_IMMUTABLE',
      `Epoch scope "${scope}" is frozen and immutable; switch packs at workspace scope so changes apply on the next Epoch`,
      409,
      { scope },
    )
  }
}

export interface CanonicalModuleDescriptor {
  readonly id: ClinMeshModuleId
  readonly layer: ModuleLayer
  readonly tier: ModuleTier
  readonly dependsOn: readonly ClinMeshModuleId[]
  readonly implementedInModuleHost: boolean
  readonly summary: string
}

export const CANONICAL_MODULE_CATALOG: readonly CanonicalModuleDescriptor[] = [
  {
    id: 'identity',
    layer: 1,
    tier: 'core',
    dependsOn: [],
    implementedInModuleHost: true,
    summary: 'Authentication, sessions, RBAC roles, workspace memberships, and scoped agent grants',
  },
  {
    id: 'hospital-catalog',
    layer: 1,
    tier: 'core',
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Declarative Hospital Configuration Pack resolution, reference data provider, and Epoch version freeze',
  },
  {
    id: 'data-governance',
    layer: 1,
    tier: 'core',
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Unified DataCatalogStore, pack lifecycle management, remotes, and Runtime Assembly Profile governance',
  },
  {
    id: 'cds',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Clinical decision support, deterministic clinical quality checks, and offline guideline retrieval',
  },
  {
    id: 'diagnostics',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'billing'],
    implementedInModuleHost: true,
    summary: 'Shared ClinicalRequestKernel for laboratory, imaging, examination, and pathology orders/results',
  },
  {
    id: 'pharmacy',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics'],
    implementedInModuleHost: true,
    summary: 'Outpatient prescriptions, inpatient medication orders, medication safety rules, and pharmacy inventory',
  },
  {
    id: 'billing',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Outpatient/inpatient billing, insurance coverage, refunds, and settlement ledger',
  },
  {
    id: 'drg-cn',
    layer: 2,
    tier: 'optional',
    dependsOn: ['hospital-catalog', 'billing'],
    implementedInModuleHost: true,
    summary: 'Optional CHS-DRG 3.0 grouping rules and synthetic payment estimation module',
  },
  {
    id: 'outpatient',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing'],
    implementedInModuleHost: true,
    summary: 'Outpatient registration, triage, consultation, EMR, diagnoses, and visit completion gates',
  },
  {
    id: 'inpatient',
    layer: 2,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing', 'outpatient'],
    implementedInModuleHost: true,
    summary: 'Inpatient admission, ward/bed allocation, transfers, surgery/PCI workflows, discharge, and medical records',
  },
  {
    id: 'case-simulation',
    layer: 3,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'data-governance', 'diagnostics', 'pharmacy', 'outpatient', 'inpatient'],
    implementedInModuleHost: true,
    summary: 'Golden Case / Case Pack materialization, Case Truth isolation, Patient Persona, Epoch reset, and simulators',
  },
  {
    id: 'analytics',
    layer: 3,
    tier: 'domain',
    dependsOn: ['identity', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Shared DuckDB Neo Analytics Gateway (read/write split, watermark cache, Semantic Compiler, Perspective Virtual Server, sandboxed Mosaic)',
  },
  {
    id: 'clinical-data',
    layer: 3,
    tier: 'domain',
    dependsOn: ['identity', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Cross-Epoch Patient Record Snapshot v1 & lightweight Collaboration Trajectory v1 on-demand projectors',
  },
  {
    id: 'retrieval',
    layer: 3,
    tier: 'domain',
    dependsOn: ['identity', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Unified medical retrieval engine host, ContentRights Policy Gateway enforcement, FTS5 derived index & shared Radar sources',
  },
  {
    id: 'automation',
    layer: 3,
    tier: 'domain',
    dependsOn: ['identity', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Unified durable schedules, coordinated approval tasks, per-actor inbox & external webhook push dispatcher',
  },
  {
    id: 'agent-runtime',
    layer: 4,
    tier: 'domain',
    dependsOn: ['identity', 'hospital-catalog', 'outpatient', 'inpatient', 'case-simulation'],
    implementedInModuleHost: true,
    summary: 'pi-durable assistant runtime, OperationClient tool projections, OpenArtifact, and patient dialogue agents',
  },
  {
    id: 'voice',
    layer: 4,
    tier: 'optional',
    dependsOn: ['identity', 'agent-runtime'],
    implementedInModuleHost: true,
    summary: 'Optional realtime speech STT/TTS proxy and Web Speech degradation module',
  },
  {
    id: 'fhir-interop',
    layer: 4,
    tier: 'optional',
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Optional FHIR R5 5.0.0 HTTP interoperability façade',
  },
  {
    id: 'lakehouse',
    layer: 4,
    tier: 'optional',
    dependsOn: ['data-governance'],
    implementedInModuleHost: true,
    summary: 'Optional analytical lakehouse sync (DuckDB/DuckLake Parquet + SQL on FHIR) and research cohort export module',
  },
  {
    id: 'agent-mirage',
    layer: 4,
    tier: 'optional',
    dependsOn: ['data-governance', 'agent-runtime'],
    implementedInModuleHost: true,
    summary: 'Optional Mirage VFS and virtual CLI projection adapter',
  },
  {
    id: 'applications',
    layer: 4,
    tier: 'optional',
    dependsOn: ['identity', 'data-governance', 'analytics'],
    implementedInModuleHost: true,
    summary: 'Agent-native Clinical Application Platform (Host-Native React, DuckDB Semantic Analytics, esbuild TSX Sandbox, App Package)',
  },
  {
    id: 'compute',
    layer: 4,
    tier: 'optional',
    dependsOn: ['identity', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Optional Unified Compute Job Runtime (Trusted SQL, Local uv/Python, Isolated Container & Docling PDF parsing)',
  },
  {
    id: 'research',
    layer: 4,
    tier: 'optional',
    dependsOn: ['identity', 'data-governance', 'analytics'],
    implementedInModuleHost: true,
    summary: 'Optional Research & Guideline Intelligence, Research Studio, Research Bundles & Two-Layer Independent Verifier',
  },
] as const

export const DEFAULT_ENABLED_MODULE_IDS: readonly ClinMeshModuleId[] = CANONICAL_MODULE_CATALOG
  .filter(entry => entry.tier !== 'optional')
  .map(entry => entry.id)

const nonBlankString = z.string().trim().min(1)
const localDirectoryPathSchema = z.string().trim().min(1).max(1_024).refine(
  value => !value.includes('\0'),
  'Directory path must not contain NUL bytes',
)

export const catalogAssetsQuerySchema = z.object({
  category: assetCategorySchema.optional(),
  classification: dataClassificationSchema.optional(),
  packKind: packKindSchema.optional(),
  query: z.string().trim().min(1).max(200).optional(),
}).strict()

export const assetInspectQuerySchema = z.object({
  version: z.string().trim().min(1).max(128).optional(),
}).strict()

export const packListQuerySchema = z.object({
  scope: z.string().trim().min(1).max(256).optional(),
  packKind: packKindSchema.optional(),
}).strict()

export const packVerifyRequestSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  verifyMediaBlobs: z.boolean().optional(),
}).strict()

export const packActivateRequestSchema = z.object({
  scope: z.string().trim().min(1).max(256).default('workspace:workspace-demo'),
  packKind: packKindSchema,
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  packDir: localDirectoryPathSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const packSwitchRequestSchema = z.object({
  scope: z.string().trim().min(1).max(256).default('workspace:workspace-demo'),
  packKind: packKindSchema,
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  packDir: localDirectoryPathSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const packRollbackRequestSchema = z.object({
  scope: z.string().trim().min(1).max(256).default('workspace:workspace-demo'),
  packKind: packKindSchema,
  packId: safeSingleSegmentIdSchema,
  targetVersion: safeSingleSegmentIdSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const packExportRequestSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  outputDir: localDirectoryPathSchema,
}).strict()

export const packImportRequestSchema = z.object({
  bundleDir: localDirectoryPathSchema,
}).strict()

export const remoteCredentialInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('s3'),
    accessKeyId: z.string().min(1).max(512),
    secretAccessKey: z.string().min(1).max(2_048),
    sessionToken: z.string().min(1).max(4_096).optional(),
  }).strict(),
  z.object({
    kind: z.literal('huggingface'),
    token: z.string().min(1).max(2_048),
  }).strict(),
])

export const remoteUpsertRequestSchema = z.object({
  remote: artifactRemoteConfigSchema,
  credentials: remoteCredentialInputSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.credentials !== undefined && value.remote.kind !== value.credentials.kind) {
    ctx.addIssue({
      code: 'custom',
      path: ['credentials', 'kind'],
      message: `Credential kind "${value.credentials.kind}" does not match remote kind "${value.remote.kind}"`,
    })
  }
})

export const remotePushRequestSchema = z.object({
  bundleDir: localDirectoryPathSchema.optional(),
  packId: safeSingleSegmentIdSchema.optional(),
  version: safeSingleSegmentIdSchema.optional(),
}).strict().refine(
  value => value.bundleDir !== undefined || (value.packId !== undefined && value.version !== undefined),
  { message: 'Either bundleDir or both packId and version must be provided' },
)

export const remotePullRequestSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  downloadMedia: z.boolean().optional(),
}).strict()

export const assemblyProfileUpdateRequestSchema = z.object({
  enabledModules: z.array(z.enum(CLINMESH_MODULE_IDS)).min(1),
  activatedPacks: z.object({
    environmentBundle: nonBlankString.optional(),
    hospitalConfig: nonBlankString.optional(),
    reference: nonBlankString.optional(),
    knowledge: nonBlankString.optional(),
    casePacks: z.array(nonBlankString).optional(),
    datasetPackages: z.array(nonBlankString).optional(),
    appPackages: z.array(nonBlankString).optional(),
  }).strict().optional(),
}).strict()

export const policyAuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict()

export const dataSourceListQuerySchema = z.object({
  kind: dataSourceKindSchema.optional(),
}).strict()

export const profileAssetQuerySchema = z.object({
  version: z.string().trim().min(1).max(128).optional(),
}).strict()

export {
  dataSourceKindSchema,
  dataSourceSyncRequestSchema,
  policyEvaluationRequestSchema,
  profileAssetRequestSchema,
  updateWorkspacePolicyRequestSchema,
  upsertDataSourceRequestSchema,
}

export type CatalogAssetsQuery = z.infer<typeof catalogAssetsQuerySchema>
export type DataSourceListQuery = z.infer<typeof dataSourceListQuerySchema>
export type ProfileAssetQuery = z.infer<typeof profileAssetQuerySchema>
export type { DataSourceSyncRequest, ProfileAssetRequest, UpsertDataSourceRequest }
export type PackListQuery = z.infer<typeof packListQuerySchema>
export type PackVerifyRequest = z.infer<typeof packVerifyRequestSchema>
export type PackActivateRequest = z.infer<typeof packActivateRequestSchema>
export type PackSwitchRequest = z.infer<typeof packSwitchRequestSchema>
export type PackRollbackRequest = z.infer<typeof packRollbackRequestSchema>
export type PackExportRequest = z.infer<typeof packExportRequestSchema>
export type PackImportRequest = z.infer<typeof packImportRequestSchema>
export type RemoteCredentialInput = z.infer<typeof remoteCredentialInputSchema>
export type RemoteUpsertRequest = z.infer<typeof remoteUpsertRequestSchema>
export type RemotePushRequest = z.infer<typeof remotePushRequestSchema>
export type RemotePullRequest = z.infer<typeof remotePullRequestSchema>
export type AssemblyProfileUpdateRequest = z.infer<typeof assemblyProfileUpdateRequestSchema>
