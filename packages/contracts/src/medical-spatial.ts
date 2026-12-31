import { z } from 'zod'

export const MEDICAL_SPATIAL_CORE_PROXY_PREFIX = '/api/medical-spatial/v1/leases' as const

export const MEDICAL_SPATIAL_DEFAULT_LEASE_TTL_MS = 5 * 60 * 1_000
export const MEDICAL_SPATIAL_DEFAULT_RENEW_INTERVAL_MS = 60 * 1_000
export const MEDICAL_SPATIAL_DEFAULT_IDLE_GRACE_MS = 3_000
export const MEDICAL_SPATIAL_DEFAULT_CLINICAL_IDLE_GRACE_MS = 60_000
export const MEDICAL_SPATIAL_DEFAULT_MAX_LIFETIME_MS = 60 * 60 * 1_000
export const MEDICAL_SPATIAL_DEFAULT_MAX_SESSIONS = 4
export const MEDICAL_SPATIAL_DEFAULT_PROXY_MAX_BODY_BYTES = 512 * 1024 * 1024
export const MEDICAL_SPATIAL_DEFAULT_RESEARCH_PROJECT_ID = 'research' as const
export const MEDICAL_SPATIAL_DEFAULT_CLINICAL_PROJECT_ID = 'clinical-study' as const

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PINNED_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[1-9]\d*$/

const WINDOWS_PATH_RE = /(?:^|[\s"'`(=:[,])([A-Za-z]:[\\/][^\s"'`)\]]+)/
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'`)\]]+/
const FILE_URI_RE = /\bfile:\/\/\/?[^\s"'`)\]]+/i
const POSIX_LOCAL_PATH_RE = /(?:^|[\s"'`(=:[,])\/(?:Users|home|root|var|tmp|opt|etc|usr|Volumes|mnt|srv|media|private\/var)\/[^\s"'`)\]]+/
const DOT_DATA_PATH_RE = /(?:^|[\s"'`(=:[,/\\])\.data[\\/][^\s"'`)\]]+/
const SECRET_TOKEN_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]{8,}|ms_(?:browser|cli|agent|service|tok)_[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]{20,})\b/i

export function containsLocalFilesystemPath(value: string): boolean {
  return (
    WINDOWS_PATH_RE.test(value)
    || UNC_PATH_RE.test(value)
    || FILE_URI_RE.test(value)
    || POSIX_LOCAL_PATH_RE.test(value)
    || DOT_DATA_PATH_RE.test(value)
  )
}

export function containsMedicalSpatialSecret(value: string): boolean {
  return SECRET_TOKEN_RE.test(value)
}

export function sanitizeMedicalSpatialPublicMessage(raw: unknown, fallback: string): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : ''
  const trimmed = text.replace(/[\r\n\t]+/g, ' ').trim()
  if (
    trimmed.length === 0
    || containsLocalFilesystemPath(trimmed)
    || containsMedicalSpatialSecret(trimmed)
  ) {
    return fallback
  }
  return trimmed.slice(0, 240)
}

export function isMedicalSpatialLoopbackOrigin(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.includes('*')) return false
  try {
    const parsed = new URL(value)
    const port = Number(parsed.port)
    return (
      parsed.origin === value
      && parsed.protocol === 'http:'
      && parsed.hostname === '127.0.0.1'
      && Number.isInteger(port)
      && port >= 1
      && port <= 65_535
      && parsed.username === ''
      && parsed.password === ''
    )
  } catch {
    return false
  }
}

export function isMedicalSpatialParentOrigin(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.includes('*')) return false
  try {
    const parsed = new URL(value)
    return (
      parsed.origin === value
      && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.username === ''
      && parsed.password === ''
      && parsed.hostname.length > 0
    )
  } catch {
    return false
  }
}

export const medicalSpatialSafeIdSchema = z.string().trim().regex(
  SAFE_ID_RE,
  'Identifier must contain only letters, digits, dots, hyphens, or underscores',
)

export const medicalSpatialProjectIdSchema = z.string().trim().regex(
  PROJECT_ID_RE,
  'Project identifier must contain 1-64 letters, digits, hyphens, or underscores',
)

export const medicalSpatialPinnedRefSchema = z.string().trim().regex(
  PINNED_REF_RE,
  'Pinned artifact reference must match "<id>@<positive-revision>"',
)

export const medicalSpatialLoopbackOriginSchema = z.string().trim().refine(
  isMedicalSpatialLoopbackOrigin,
  'Medical Spatial sidecar origin must be an exact http://127.0.0.1:<port> loopback origin',
)

export const medicalSpatialParentOriginSchema = z.string().trim().refine(
  isMedicalSpatialParentOrigin,
  'Embed parent origin must be an exact http(s) origin without wildcards',
)

const localFilesystemPathInputSchema = z.string().trim().min(1).max(2_048).refine(
  value => !value.includes('\0'),
  'Configured path must not contain NUL bytes',
)

export const medicalSpatialRuntimeConfigSchema = z.object({
  root: localFilesystemPathInputSchema.optional(),
  serverEntry: localFilesystemPathInputSchema.optional(),
  workerCommand: localFilesystemPathInputSchema.optional(),
  workerArgs: z.array(z.string().max(1_024)).max(64).optional(),
  workspaceDir: localFilesystemPathInputSchema.optional(),
  projectId: medicalSpatialProjectIdSchema.optional(),
  clinicalProjectId: medicalSpatialProjectIdSchema.optional(),
  leaseTtlMs: z.number().int().min(50).max(24 * 60 * 60 * 1_000).optional(),
  idleGraceMs: z.number().int().min(0).max(60 * 60 * 1_000).optional(),
  maxLifetimeMs: z.number().int().min(100).max(24 * 60 * 60 * 1_000).optional(),
  maxSessions: z.number().int().min(1).max(32).optional(),
  maxProxyBodyBytes: z.number().int().min(1_024).max(4 * 1024 * 1024 * 1024).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.workerArgs !== undefined && value.workerCommand === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['workerArgs'],
      message: 'workerArgs requires workerCommand to be configured',
    })
  }
})

export type MedicalSpatialRuntimeConfig = z.infer<typeof medicalSpatialRuntimeConfigSchema>

/** Parses `CLINMESH_MEDICAL_SPATIAL_WORKER_ARGS` from either a JSON string array or whitespace-delimited tokens. */
export function parseMedicalSpatialWorkerArgsEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('[')) {
    return z.array(z.string()).parse(JSON.parse(trimmed))
  }
  return trimmed.split(/\s+/).filter(Boolean)
}

export const medicalSpatialDegradationCodeSchema = z.enum([
  'RUNTIME_NOT_CONFIGURED',
  'SERVER_ENTRY_MISSING',
  'PYTHON_WORKER_MISSING',
  'DEPLOYMENT_POLICY_RESTRICTED',
  'SIDECAR_UNAVAILABLE',
])

export type MedicalSpatialDegradationCode = z.infer<typeof medicalSpatialDegradationCodeSchema>

export const medicalSpatialRuntimeStateSchema = z.enum([
  'ready',
  'degraded',
  'unavailable',
])

export type MedicalSpatialRuntimeState = z.infer<typeof medicalSpatialRuntimeStateSchema>

export const medicalSpatialPythonWorkerStatusSchema = z.enum([
  'ready',
  'missing',
  'unconfigured',
])

export type MedicalSpatialPythonWorkerStatus = z.infer<typeof medicalSpatialPythonWorkerStatusSchema>

export const medicalSpatialStatusResponseSchema = z.object({
  enabled: z.boolean(),
  state: medicalSpatialRuntimeStateSchema,
  available: z.boolean(),
  clinicalBridgeAvailable: z.boolean(),
  pythonWorkerAvailable: z.boolean(),
  pythonWorkerStatus: medicalSpatialPythonWorkerStatusSchema,
  degradedReasonCode: medicalSpatialDegradationCodeSchema.nullable(),
  degradedMessage: z.string().max(400).nullable(),
  writeAllowed: z.boolean(),
  exportAllowed: z.boolean(),
  assistantEnabled: z.literal(false),
  activeLeaseCount: z.number().int().nonnegative(),
  allowedEmbedOrigins: z.array(medicalSpatialParentOriginSchema),
  workspaceIsolation: z.literal('zone-2-medical-spatial'),
}).strict()

export type MedicalSpatialStatusResponse = z.infer<typeof medicalSpatialStatusResponseSchema>

export const medicalSpatialCreateSessionRequestSchema = z.object({
  projectId: medicalSpatialProjectIdSchema.optional(),
  readOnly: z.boolean().optional(),
  forceReconnect: z.boolean().optional(),
}).strict()

export type MedicalSpatialCreateSessionRequest = z.infer<typeof medicalSpatialCreateSessionRequestSchema>

export const medicalSpatialCreateStudySessionRequestSchema = z.object({}).strict()

export type MedicalSpatialCreateStudySessionRequest = z.infer<typeof medicalSpatialCreateStudySessionRequestSchema>

/**
 * Explicit allowlist of Core operation IDs exposed through the ClinMesh same-origin proxy.
 * Administrative and arbitrary-code-execution operations (`workspace.backup`, `workspace.restore`,
 * `workspace.inspectBackup`, `exec.*`, `probe.*`, `comment.send`/`cancelDelivery`/`reassignDelivery`)
 * are intentionally excluded.
 */
export const ALLOWED_MEDICAL_SPATIAL_CORE_OPERATIONS: ReadonlySet<string> = new Set([
  // Workspace & project discovery / exchange (superseded Base64 project.import excluded in favor of binary POST /v1/projects/import)
  'workspace.inspect',
  'project.list',
  'project.inspect',
  'project.create',
  'project.export',
  // Volume & segmentation import / read
  'study.import',
  'nifti.inspectHeader',
  'nifti.importVolume',
  'nifti.importMask',
  'segmentation.import',
  'segmentation.inspect',
  'segmentation.readMask',
  'segmentation.updateSegmentSemantics',
  // Draft editing & history
  'draft.list',
  'draft.create',
  'draft.inspect',
  'draft.undo',
  'draft.redo',
  'draft.submitReview',
  'annotation.applyStroke',
  'annotation.applyContour',
  'checkpoint.compact',
  'history.diff',
  'history.restore',
  // Review & spatial comments
  'review.validateCandidate',
  'review.list',
  'review.inspect',
  'review.getApprovedHead',
  'review.approve',
  'review.reject',
  'review.setPolicy',
  'comment.list',
  'comment.inspect',
  'comment.create',
  'comment.reply',
  'comment.resolve',
  // 3D reconstruction, geometry, P1 spatial operators & registration
  'spatial.reconstruct',
  'spatial.inspectMesh',
  'spatial.volume',
  'spatial.distance',
  'spatial.inspectDistance',
  'spatial.compareGrids',
  'spatial.resample',
  'spatial.register',
  'spatial.importFlirtRegistration',
  'segmentation.components',
  'segmentation.morphology',
  'segmentation.filterIslands',
  'segmentation.interpolate',
  'segmentation.regionGrow',
  'vascular.territory',
  // Local AI segmentation & weights
  'ai.listModels',
  'ai.configureModels',
  'ai.prepareWeights',
  'ai.runSegmentation',
  // Authorized exports (independently gated by DeploymentPolicyGuard local-file-export)
  'export.inspect',
  'export.nifti',
  'export.volumeNifti',
  'export.seg',
  'export.mesh',
  // Research runs & saved scenes
  'run.list',
  'run.inspect',
  'run.listEvents',
  'run.replay',
  'scene.list',
  'scene.inspect',
  'scene.save',
])

const READ_ONLY_MEDICAL_SPATIAL_CORE_OPERATIONS: ReadonlySet<string> = new Set([
  'workspace.inspect',
  'project.list',
  'project.inspect',
  'nifti.inspectHeader',
  'segmentation.inspect',
  'segmentation.readMask',
  'draft.list',
  'draft.inspect',
  'history.diff',
  'review.validateCandidate',
  'review.list',
  'review.inspect',
  'review.getApprovedHead',
  'comment.list',
  'comment.inspect',
  'spatial.inspectMesh',
  'spatial.inspectDistance',
  'spatial.compareGrids',
  'ai.listModels',
  'export.inspect',
  'run.list',
  'run.inspect',
  'run.listEvents',
  'run.replay',
  'scene.list',
  'scene.inspect',
])

const ALLOWED_CORE_PROXY_GET_PATTERNS: readonly RegExp[] = [
  /^\/v1\/health$/,
  /^\/v1\/operations$/,
  /^\/v1\/operations\/([A-Za-z0-9._-]+)$/,
  /^\/v1\/jobs\/[A-Za-z0-9._-]+$/,
  /^\/v1\/uploads\/[A-Za-z0-9._-]+$/,
  /^\/v1\/artifacts$/,
  /^\/v1\/artifacts\/[A-Za-z0-9._-]+\/revisions\/[1-9]\d*$/,
  /^\/v1\/assets\/[A-Za-z0-9._-]+$/,
  /^\/v1\/events$/,
  /^\/v1\/runs\/[A-Za-z0-9._-]+\/replay$/,
  /^\/v1\/runs\/[A-Za-z0-9._-]+\/events$/,
  /^\/v1\/workspaces\/[A-Za-z0-9._-]+$/,
  /^\/v1\/projects\/[A-Za-z0-9_-]+\/exports\/[A-Za-z0-9._-]+$/,
  /^\/v1\/projects\/[A-Za-z0-9_-]+\/provenance$/,
]

const ALLOWED_CORE_PROXY_POST_PATTERNS: readonly RegExp[] = [
  /^\/v1\/worker\/recover$/,
  /^\/v1\/operations\/([A-Za-z0-9._-]+)$/,
  /^\/v1\/observations\/bundle$/,
  /^\/v1\/jobs\/[A-Za-z0-9._-]+\/cancel$/,
  /^\/v1\/uploads$/,
  /^\/v1\/uploads\/[A-Za-z0-9._-]+\/files$/,
  /^\/v1\/runs\/[A-Za-z0-9._-]+\/archive$/,
  /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/projects$/,
  /^\/v1\/projects\/[A-Za-z0-9_-]+\/export$/,
  /^\/v1\/projects\/import$/,
]

const CORE_PROXY_OPERATION_PATH_RE = /^\/v1\/operations\/([A-Za-z0-9._-]+)$/

const CORE_PROXY_SSE_PATTERNS: readonly RegExp[] = [
  /^\/v1\/events$/,
  /^\/v1\/runs\/[A-Za-z0-9._-]+\/events$/,
]

const CORE_PROXY_EXPORT_PATTERNS: readonly RegExp[] = [
  /^\/v1\/projects\/[A-Za-z0-9_-]+\/export$/,
  /^\/v1\/projects\/[A-Za-z0-9_-]+\/exports\/[A-Za-z0-9._-]+$/,
  /^\/v1\/operations\/project\.export$/,
  /^\/v1\/operations\/export\.[A-Za-z0-9_]+$/,
  /^\/v1\/operations\/workspace\.backup$/,
]

/**
 * Validates that a proxied Medical Spatial Core path strictly matches the narrow
 * `/v1/*` allowlist (including explicit Core operation IDs) and contains no path
 * traversal, encoded dots, or NUL bytes.
 */
export function isAllowedMedicalSpatialCoreProxyPath(method: string, corePath: string): boolean {
  if (
    typeof corePath !== 'string'
    || corePath.length === 0
    || corePath.length > 512
    || corePath.includes('..')
    || corePath.includes('\\')
    || corePath.includes('\0')
    || /%2e|%2f|%5c/i.test(corePath)
  ) {
    return false
  }
  const upper = method.toUpperCase()
  const patterns = upper === 'GET'
    ? ALLOWED_CORE_PROXY_GET_PATTERNS
    : upper === 'POST'
      ? ALLOWED_CORE_PROXY_POST_PATTERNS
      : null
  if (patterns === null) return false
  if (!patterns.some(re => re.test(corePath))) return false
  const opMatch = CORE_PROXY_OPERATION_PATH_RE.exec(corePath)
  if (opMatch !== null) {
    return ALLOWED_MEDICAL_SPATIAL_CORE_OPERATIONS.has(opMatch[1]!)
  }
  return true
}

export function isMedicalSpatialCoreExportPath(corePath: string): boolean {
  return CORE_PROXY_EXPORT_PATTERNS.some(re => re.test(corePath))
}

export function isMedicalSpatialCoreSsePath(corePath: string): boolean {
  return CORE_PROXY_SSE_PATTERNS.some(re => re.test(corePath))
}

/**
 * Returns true when a proxied Core request mutates workspace/project state and must
 * dynamically satisfy DeploymentPolicyGuard (`plugin-write-business-db`).
 */
export function isMedicalSpatialCoreWritePath(method: string, corePath: string): boolean {
  if (method.toUpperCase() !== 'POST') return false
  if (corePath === '/v1/observations/bundle' || corePath === '/v1/worker/recover') {
    return false
  }
  if (/^\/v1\/jobs\/[A-Za-z0-9._-]+\/cancel$/.test(corePath)) {
    return false
  }
  const opMatch = CORE_PROXY_OPERATION_PATH_RE.exec(corePath)
  if (opMatch !== null) {
    return !READ_ONLY_MEDICAL_SPATIAL_CORE_OPERATIONS.has(opMatch[1]!)
  }
  return true
}

export function buildMedicalSpatialCoreProxyBasePath(leaseId: string): string {
  return `${MEDICAL_SPATIAL_CORE_PROXY_PREFIX}/${encodeURIComponent(leaseId)}/core`
}

export const medicalSpatialViewerPreferencesSchema = z.object({
  hangingLayout: z.enum(['2x2', '1+2', 'single', '3d']).default('2x2'),
  defaultCtWindowPreset: z.enum(['lung', 'mediastinum', 'bone', 'abdomen', 'liver-narrow']).default('lung'),
  maskOpacityPct: z.number().int().min(10).max(100).default(45),
  contourOnly: z.boolean().default(false),
}).strict()

export type MedicalSpatialViewerPreferences = z.infer<typeof medicalSpatialViewerPreferencesSchema>

export const medicalSpatialSessionResponseSchema = z.object({
  leaseId: medicalSpatialSafeIdSchema,
  leaseExpiresAt: z.iso.datetime({ offset: true }),
  renewIntervalMs: z.number().int().positive(),
  coreProxyBasePath: z.string().regex(/^\/api\/medical-spatial\/v1\/leases\/[A-Za-z0-9._-]+\/core$/),
  workspaceId: medicalSpatialSafeIdSchema,
  projectId: medicalSpatialProjectIdSchema,
  readOnly: z.boolean(),
  volumeRef: medicalSpatialPinnedRefSchema.optional(),
  segmentationRef: medicalSpatialPinnedRefSchema.optional(),
  assistantEnabled: z.literal(false),
  exportAllowed: z.boolean(),
  pythonWorkerAvailable: z.boolean(),
  degradedReasonCode: medicalSpatialDegradationCodeSchema.nullable(),
  degradedMessage: z.string().max(400).nullable(),
}).strict()

export type MedicalSpatialSessionResponse = z.infer<typeof medicalSpatialSessionResponseSchema>

export const medicalSpatialRenewLeaseResponseSchema = z.object({
  leaseId: medicalSpatialSafeIdSchema,
  renewed: z.literal(true),
  leaseExpiresAt: z.iso.datetime({ offset: true }),
}).strict()

export type MedicalSpatialRenewLeaseResponse = z.infer<typeof medicalSpatialRenewLeaseResponseSchema>

export const medicalSpatialReleaseLeaseResponseSchema = z.object({
  leaseId: medicalSpatialSafeIdSchema,
  released: z.literal(true),
}).strict()

export type MedicalSpatialReleaseLeaseResponse = z.infer<typeof medicalSpatialReleaseLeaseResponseSchema>

export const medicalSpatialArtifactRefSchema = z.object({
  id: medicalSpatialSafeIdSchema,
  revision: z.number().int().positive(),
}).strict()

export type MedicalSpatialArtifactRef = z.infer<typeof medicalSpatialArtifactRefSchema>

export const medicalSpatialStudySessionOperationInputSchema = z.object({
  studyId: medicalSpatialSafeIdSchema,
}).strict()

export type MedicalSpatialStudySessionOperationInput = z.infer<typeof medicalSpatialStudySessionOperationInputSchema>

export const medicalSpatialStudyResearchHandoffRequestSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
}).strict()

export type MedicalSpatialStudyResearchHandoffRequest = z.infer<typeof medicalSpatialStudyResearchHandoffRequestSchema>

export const medicalSpatialStudyResearchHandoffOperationInputSchema = z.object({
  studyId: medicalSpatialSafeIdSchema,
  title: z.string().trim().min(1).max(80).optional(),
}).strict()

export type MedicalSpatialStudyResearchHandoffOperationInput = z.infer<typeof medicalSpatialStudyResearchHandoffOperationInputSchema>

export const medicalSpatialStudyResearchHandoffResponseSchema = z.object({
  projectId: medicalSpatialProjectIdSchema,
  projectName: z.string().min(1).max(120),
  volumeRef: medicalSpatialPinnedRefSchema,
  title: z.string().min(1).max(120),
  alreadyImported: z.boolean(),
}).strict()

export type MedicalSpatialStudyResearchHandoffResponse = z.infer<typeof medicalSpatialStudyResearchHandoffResponseSchema>

export const medicalSpatialClinicalAiAdvisorySurfaceSchema = z.object({
  segmentId: medicalSpatialSafeIdSchema,
  label: z.string().min(1).max(120),
  meshRef: medicalSpatialPinnedRefSchema,
  binaryGeometryAssetId: medicalSpatialSafeIdSchema,
  triangleCount: z.number().int().nonnegative(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  maxDiameterMm: z.number().finite().nonnegative().nullable(),
  boundsLPS: z.tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
  ]).nullable(),
}).strict()

export type MedicalSpatialClinicalAiAdvisorySurface = z.infer<typeof medicalSpatialClinicalAiAdvisorySurfaceSchema>

export const medicalSpatialAiBackendSchema = z.enum([
  'totalsegmentator',
  'heuristic-smoke',
])

export const medicalSpatialClinicalAiAdvisoryRequestSchema = z.object({
  modelId: medicalSpatialSafeIdSchema.optional(),
  backend: medicalSpatialAiBackendSchema.optional(),
  device: z.enum(['auto', 'gpu', 'cpu']).optional(),
  force: z.boolean().optional(),
}).strict()

export type MedicalSpatialClinicalAiAdvisoryRequest = z.infer<typeof medicalSpatialClinicalAiAdvisoryRequestSchema>

export const medicalSpatialClinicalAiAdvisoryOperationInputSchema =
  medicalSpatialClinicalAiAdvisoryRequestSchema.extend({
    studyId: medicalSpatialSafeIdSchema,
  }).strict()

export type MedicalSpatialClinicalAiAdvisoryOperationInput = z.infer<typeof medicalSpatialClinicalAiAdvisoryOperationInputSchema>

export const medicalSpatialClinicalAiAdvisoryResponseSchema = z.object({
  ready: z.boolean(),
  cached: z.boolean(),
  advisoryNotice: z.string().min(1).max(200),
  modelId: medicalSpatialSafeIdSchema.optional(),
  modelDisplayName: z.string().min(1).max(160).optional(),
  backend: z.string().min(1).max(64).optional(),
  deviceUsed: z.string().min(1).max(64).optional(),
  generatedAt: z.iso.datetime({ offset: true }).optional(),
  session: medicalSpatialSessionResponseSchema.optional(),
  segmentationRef: medicalSpatialPinnedRefSchema.optional(),
  surfaces: z.array(medicalSpatialClinicalAiAdvisorySurfaceSchema),
}).strict()

export type MedicalSpatialClinicalAiAdvisoryResponse = z.infer<typeof medicalSpatialClinicalAiAdvisoryResponseSchema>
