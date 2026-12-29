import {
  artifactRemoteConfigSchema,
  assetCategorySchema,
  dataClassificationSchema,
  packKindSchema,
  safeSingleSegmentIdSchema,
} from '@clinmesh/contracts/data-foundation'
import { z } from 'zod'
import {
  CLINMESH_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
  clinMeshModuleIdSchema,
  moduleWorldSchema,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
} from '../../../kernel/module-catalog.ts'

export { DEFAULT_ENABLED_MODULE_IDS }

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
  readonly worlds: readonly ModuleWorld[]
  readonly disabledRoutePrefixes: readonly string[]
  readonly experimental?: true
  readonly dependsOn: readonly ClinMeshModuleId[]
  readonly implementedInModuleHost: boolean
  readonly summary: string
}

interface CanonicalModuleMetadata {
  readonly dependsOn: readonly ClinMeshModuleId[]
  readonly implementedInModuleHost: boolean
  readonly summary: string
}

const CANONICAL_MODULE_METADATA: Readonly<Record<ClinMeshModuleId, CanonicalModuleMetadata>> = {
  identity: {
    dependsOn: [],
    implementedInModuleHost: true,
    summary: 'Authentication, sessions, RBAC roles, workspace memberships, and scoped agent grants',
  },
  'hospital-catalog': {
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Declarative Hospital Configuration Pack resolution, reference data provider, and Epoch version freeze',
  },
  'data-governance': {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Unified DataCatalogStore, local pack lifecycle management, and Runtime Assembly Profile governance',
  },
  'clinical-evidence': {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Clinical Fact Ledger & external verification, Disease Pack registry/activation/exam harness, local ingestion, and identity quarantine',
  },
  cds: {
    dependsOn: ['identity', 'hospital-catalog', 'clinical-evidence'],
    implementedInModuleHost: true,
    summary: 'Clinical decision support, clinical prompt cards, deterministic clinical quality checks, and offline guideline retrieval',
  },
  diagnostics: {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Shared ClinicalRequestKernel for laboratory, imaging, examination, and pathology orders/results',
  },
  pharmacy: {
    dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics'],
    implementedInModuleHost: true,
    summary: 'Outpatient prescriptions, inpatient medication orders, medication safety rules, and pharmacy inventory',
  },
  billing: {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Outpatient/inpatient billing, insurance coverage, refunds, and settlement ledger',
  },
  'drg-cn': {
    dependsOn: ['hospital-catalog', 'billing'],
    implementedInModuleHost: true,
    summary: 'Optional CHS-DRG 3.0 grouping rules and synthetic payment estimation module',
  },
  'remote-distribution': {
    dependsOn: ['identity', 'hospital-catalog', 'data-governance'],
    implementedInModuleHost: true,
    summary: 'Optional artifact remote registry and remote pack push/pull distribution plugin',
  },
  previsit: {
    dependsOn: ['identity', 'clinical-evidence'],
    implementedInModuleHost: true,
    summary: '预问诊任务、患者填写与交接包',
  },
  outpatient: {
    dependsOn: ['identity', 'hospital-catalog', 'clinical-evidence'],
    implementedInModuleHost: true,
    summary: 'Outpatient registration, triage, consultation, EMR, diagnoses, and visit completion gates',
  },
  inpatient: {
    dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing', 'outpatient'],
    implementedInModuleHost: true,
    summary: 'Inpatient admission, ward/bed allocation, transfers, surgery/PCI workflows, discharge, and medical records',
  },
  'longitudinal-care': {
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Diagnostic closure and pending outpatient report handoff',
  },
  'clinical-proposal': {
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Unified clinical changeset, agent draft proposals, clinician locking/adoption, static precheck, and legacy draft ownership guard',
  },
  'case-simulation': {
    dependsOn: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence'],
    implementedInModuleHost: true,
    summary: 'Golden Case / Case Pack materialization, Case Truth isolation, Patient Persona, Epoch reset, and simulators',
  },
  'agent-runtime': {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'pi-durable assistant runtime, OperationClient tool projections, artifacts, and patient dialogue agents',
  },
  voice: {
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Optional realtime speech STT/TTS proxy and Web Speech degradation module',
  },
  'fhir-interop': {
    dependsOn: ['identity', 'hospital-catalog'],
    implementedInModuleHost: true,
    summary: 'Optional FHIR R5 5.0.0 HTTP interoperability façade',
  },
  'collaboration-canvas': {
    dependsOn: ['identity', 'agent-runtime'],
    implementedInModuleHost: true,
    summary: 'Optional Open Artifact collaborative canvas daemon, routes, and assistant tools plugin',
  },
  'imaging-viewer': {
    dependsOn: [],
    implementedInModuleHost: true,
    summary: 'Optional frontend DICOM imaging and WSI pathology slide viewer plugin',
  },
  lakehouse: {
    dependsOn: ['data-governance'],
    implementedInModuleHost: true,
    summary: 'Optional clinical research space and DuckLake analytical lakehouse (DuckDB/Parquet + SQL on FHIR) plugin',
  },
  'agent-mirage': {
    dependsOn: ['data-governance', 'agent-runtime'],
    implementedInModuleHost: true,
    summary: 'Optional Mirage VFS and virtual CLI projection adapter',
  },
  'medical-spatial': {
    dependsOn: ['identity'],
    implementedInModuleHost: true,
    summary: 'Optional Medical Spatial 3D imaging sidecar workbench and read-only clinical CT MPR viewer plugin',
  },
}

export const CANONICAL_MODULE_CATALOG: readonly CanonicalModuleDescriptor[] = CLINMESH_MODULE_CATALOG.map((entry) => {
  const metadata = CANONICAL_MODULE_METADATA[entry.id]
  return {
    id: entry.id,
    layer: entry.layer,
    tier: entry.tier,
    worlds: entry.worlds,
    disabledRoutePrefixes: entry.disabledRoutePrefixes,
    ...(entry.experimental === true ? { experimental: true as const } : {}),
    dependsOn: metadata.dependsOn,
    implementedInModuleHost: metadata.implementedInModuleHost,
    summary: metadata.summary,
  }
})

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
  scope: z.string().trim().min(1).max(256).optional(),
  packKind: packKindSchema,
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  packDir: localDirectoryPathSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const packSwitchRequestSchema = z.object({
  scope: z.string().trim().min(1).max(256).optional(),
  packKind: packKindSchema,
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentIdSchema,
  packDir: localDirectoryPathSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const packRollbackRequestSchema = z.object({
  scope: z.string().trim().min(1).max(256).optional(),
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
  worldMode: moduleWorldSchema.optional(),
  enabledModules: z.array(clinMeshModuleIdSchema).min(1),
  activatedPacks: z.object({
    environmentBundle: nonBlankString.optional(),
    hospitalConfig: nonBlankString.optional(),
    reference: nonBlankString.optional(),
    knowledge: nonBlankString.optional(),
    casePacks: z.array(nonBlankString).optional(),
    datasetPackages: z.array(nonBlankString).optional(),
  }).strict().optional(),
}).strict()

export type CatalogAssetsQuery = z.infer<typeof catalogAssetsQuerySchema>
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
