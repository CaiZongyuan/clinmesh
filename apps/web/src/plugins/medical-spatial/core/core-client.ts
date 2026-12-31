import { sanitizeMedicalSpatialPublicMessage } from '@clinmesh/contracts/medical-spatial'
import { z } from 'zod'
import { buildPractitionerRoleHeader } from '../../../shell/page-practitioner-role.ts'
import type { AffineMatrix4x4, ArtifactRef, RegularGrid, VoxelDtype } from './mpr-geometry.ts'

export class MedicalSpatialCoreClientError extends Error {
  readonly code: string
  readonly status: number
  readonly retryable: boolean

  constructor(code: string, message: string, status: number, retryable = false) {
    super(sanitizeMedicalSpatialPublicMessage(message, '三维影像核心服务请求失败。'))
    this.name = 'MedicalSpatialCoreClientError'
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}

const coreEnvelopeSchema = z.object({
  ok: z.boolean().optional(),
  jobId: z.string().min(1).nullable().optional(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    retryable: z.boolean().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough()

const coreJobSchema = z.object({
  jobId: z.string().min(1).optional(),
  status: z.string().min(1),
  progress: z.union([
    z.number().finite(),
    z.object({
      percent: z.number().finite().optional(),
      phase: z.string().optional(),
      message: z.string().optional(),
    }).passthrough(),
  ]).nullable().optional(),
  stage: z.string().nullable().optional(),
  result: z.unknown().nullable().optional(),
  error: z.object({
    code: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough()

const wireArtifactRefSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
}).passthrough()

const wireVec3Schema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()])

const wireSsePayloadSchema = z.object({
  sequence: z.number().int().nonnegative().optional(),
  eventType: z.string().min(1).optional(),
  workspaceId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  jobId: z.string().nullable().optional(),
  operationId: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).passthrough()

const wireMorphologyResultSchema = z.object({
  segmentation: wireArtifactRefSchema.optional(),
  head: wireArtifactRefSchema.nullable().optional(),
  changed: z.boolean().optional(),
  addedVoxelCount: z.number().int().nonnegative().optional(),
  removedVoxelCount: z.number().int().nonnegative().optional(),
  voxelCountAfter: z.number().int().nonnegative().optional(),
}).passthrough()

const wireFilterIslandsResultSchema = z.object({
  segmentation: wireArtifactRefSchema.optional(),
  head: wireArtifactRefSchema.nullable().optional(),
  changed: z.boolean().optional(),
  keptComponentCount: z.number().int().nonnegative().optional(),
  removedComponentCount: z.number().int().nonnegative().optional(),
  voxelCountAfter: z.number().int().nonnegative().optional(),
}).passthrough()

const wireInterpolateResultSchema = z.object({
  segmentation: wireArtifactRefSchema.optional(),
  head: wireArtifactRefSchema.nullable().optional(),
  changed: z.boolean().optional(),
  interpolatedSliceCount: z.number().int().nonnegative().optional(),
  addedVoxelCount: z.number().int().nonnegative().optional(),
}).passthrough()

const wireRegionGrowResultSchema = z.object({
  segmentation: wireArtifactRefSchema.optional(),
  head: wireArtifactRefSchema.nullable().optional(),
  changed: z.boolean().optional(),
  grownVoxelCount: z.number().int().nonnegative().optional(),
  grownVolumeMl: z.number().finite().nonnegative().optional(),
}).passthrough()

const wireComponentsResultSchema = z.object({
  measurement: wireArtifactRefSchema.nullable().optional(),
  totalComponentCount: z.number().int().nonnegative().optional(),
  filteredComponentCount: z.number().int().nonnegative().optional(),
  components: z.array(z.object({
    componentId: z.string().min(1),
    rank: z.number().int().positive(),
    voxelCount: z.number().int().nonnegative(),
    volumeMm3: z.number().finite().nonnegative(),
    volumeMl: z.number().finite().nonnegative(),
    centroidLPS: wireVec3Schema,
  }).passthrough()),
}).passthrough()

const wireCompareGridsResultSchema = z.object({
  relation: z.string().min(1),
  sameDimensions: z.boolean(),
  sameVoxelToWorld: z.boolean(),
  requiresResample: z.boolean(),
  requiresExplicitFrameTransform: z.boolean().optional(),
  explanation: z.string().optional(),
}).passthrough()

const wireRegisterResultSchema = z.object({
  registration: wireArtifactRefSchema,
  transformType: z.enum(['rigid', 'affine']).optional(),
  finalMetricValue: z.number().finite().nullable().optional(),
  iterations: z.number().int().nonnegative().optional(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative().optional(),
}).passthrough()

const wireFlirtResultSchema = z.object({
  registration: wireArtifactRefSchema,
  transformType: z.enum(['rigid', 'affine']).optional(),
  determinantMovingToFixed: z.number().finite().nullable().optional(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative().optional(),
}).passthrough()

const wireResampleResultSchema = z.object({
  output: wireArtifactRefSchema,
  outputKind: z.enum(['volume', 'segmentation']).optional(),
}).passthrough()

const wireSurfaceDistanceResultSchema = z.object({
  measurement: wireArtifactRefSchema.nullable().optional(),
  distanceMm: z.number().finite().nonnegative(),
  pointA: wireVec3Schema,
  pointB: wireVec3Schema,
  surfacesIntersect: z.boolean().nullable().optional(),
  approximationMode: z.enum(['exact-continuous-triangle', 'vertex-sampled-approx']).optional(),
}).passthrough()

const wireVascularTerritoryResultSchema = z.object({
  territorySegmentation: wireArtifactRefSchema,
  measurement: wireArtifactRefSchema.nullable().optional(),
  organVolumeMl: z.number().finite().nonnegative().optional(),
  conserved: z.boolean().optional(),
  territories: z.array(z.object({
    vesselSegmentId: z.string(),
    vesselLabel: z.string(),
    territorySegmentId: z.string().min(1),
    territoryLabel: z.string(),
    volumeMl: z.number().finite().nonnegative(),
    fractionOfOrgan: z.number().finite().min(0).max(1),
  }).passthrough()),
}).passthrough()

function parseCorePayloadOrThrow<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new MedicalSpatialCoreClientError('INVALID_CORE_PAYLOAD', `${label}返回结构校验失败。`, 502)
  }
  return parsed.data
}

export interface CoreProjectSummary {
  readonly projectId: string
  readonly name: string
  readonly createdAt?: string | undefined
  readonly updatedAt?: string | undefined
  readonly artifactCount?: number | undefined
}

export interface CoreArtifactSummary {
  readonly id: string
  readonly kind: string
  readonly name?: string | undefined
  readonly latestRevision: number
  readonly pinnedRef: ArtifactRef
  readonly createdAt?: string | undefined
  readonly updatedAt?: string | undefined
  readonly payload?: Record<string, unknown> | undefined
}

export interface CoreArtifactRevisionDetail {
  readonly artifact: {
    readonly id: string
    readonly kind: string
    readonly name?: string | undefined
  }
  readonly revision: {
    readonly revision: number
    readonly payload: Record<string, unknown>
    readonly assetBindings: ReadonlyArray<{
      readonly role: string
      readonly asset: { readonly assetId: string; readonly mediaType?: string | undefined; readonly byteLength?: number | undefined }
    }>
  }
  readonly assets: ReadonlyArray<{
    readonly assetId: string
    readonly mediaType?: string | undefined
    readonly byteLength?: number | undefined
  }>
}

export interface CoreVolumeDescriptor {
  readonly grid: RegularGrid
  readonly dtype: VoxelDtype
  readonly byteOffset: number
  readonly assetId: string
  readonly frameId: string
  readonly defaultSlope: number
  readonly defaultIntercept: number
  readonly sliceRescale: ReadonlyMap<number, { readonly slope: number; readonly intercept: number }>
  readonly modality: string
  readonly intensityUnit: string
  readonly recommendedWindowWidth?: number | undefined
  readonly recommendedWindowLevel?: number | undefined
}

export interface CoreAssetReadResult {
  readonly bytes: Uint8Array
  readonly byteLength: number
  readonly status: number
  readonly contentType: string
  readonly contentRange: string | null
}

export interface CoreJobSnapshot {
  readonly status: string
  readonly progress?: number | undefined
  readonly stage?: string | undefined
  readonly result?: unknown
  readonly errorMessage?: string | undefined
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function parseRegularGrid(raw: unknown): RegularGrid | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const dims = obj.dimensionsXYZ
  const mat = obj.voxelToWorld
  if (
    !Array.isArray(dims) || dims.length !== 3 || !dims.every(n => typeof n === 'number' && Number.isInteger(n) && n > 0)
    || !Array.isArray(mat) || mat.length !== 16 || !mat.every(n => typeof n === 'number' && Number.isFinite(n))
  ) {
    return null
  }
  const rawDtype = typeof obj.dtype === 'string' ? obj.dtype : 'int16'
  const dtype: VoxelDtype = rawDtype === 'uint8' || rawDtype === 'uint16' || rawDtype === 'float32' ? rawDtype : 'int16'
  return {
    dimensionsXYZ: [dims[0], dims[1], dims[2]] as const,
    voxelToWorld: mat as unknown as AffineMatrix4x4,
    dtype,
  }
}

export function extractVolumeDescriptor(detail: CoreArtifactRevisionDetail): CoreVolumeDescriptor | null {
  const payload = detail.revision.payload
  const grid = parseRegularGrid(payload.regularGrid ?? payload.grid)
  if (!grid) return null

  const arrayDesc = asRecord(payload.arrayDescriptor)
  const rawDtype = typeof arrayDesc?.dtype === 'string' ? arrayDesc.dtype : grid.dtype
  const dtype: VoxelDtype = rawDtype === 'uint8' || rawDtype === 'uint16' || rawDtype === 'float32' ? rawDtype : 'int16'
  const byteOffset = typeof arrayDesc?.byteOffset === 'number' && Number.isInteger(arrayDesc.byteOffset) && arrayDesc.byteOffset >= 0
    ? arrayDesc.byteOffset
    : 0
  const computeAssetId = typeof payload.computeAssetId === 'string' && payload.computeAssetId.length > 0
    ? payload.computeAssetId
    : undefined
  const bindingAssetId = detail.revision.assetBindings.find(
    b => b.role === 'volume-data' || b.role === 'compute-volume' || b.role === 'voxel-data',
  )?.asset.assetId
  const assetId = computeAssetId ?? bindingAssetId ?? detail.assets[0]?.assetId
  if (!assetId) return null

  const defaultSlope = typeof payload.rescaleSlope === 'number' && Number.isFinite(payload.rescaleSlope) ? payload.rescaleSlope : 1
  const defaultIntercept = typeof payload.rescaleIntercept === 'number' && Number.isFinite(payload.rescaleIntercept) ? payload.rescaleIntercept : 0
  const sliceRescale = new Map<number, { readonly slope: number; readonly intercept: number }>()
  if (Array.isArray(payload.sliceRescale)) {
    for (const entry of payload.sliceRescale) {
      const rec = asRecord(entry)
      if (rec && typeof rec.zIndex === 'number' && typeof rec.slope === 'number' && typeof rec.intercept === 'number') {
        sliceRescale.set(rec.zIndex, { slope: rec.slope, intercept: rec.intercept })
      }
    }
  }

  const displayWindow = asRecord(payload.displayWindow)
  const modality = typeof payload.modality === 'string' && payload.modality.trim().length > 0 ? payload.modality : 'CT'
  const intensityUnit = typeof payload.intensityUnit === 'string' && payload.intensityUnit.trim().length > 0
    ? payload.intensityUnit
    : (modality.toUpperCase() === 'CT' ? 'HU' : 'arbitrary')

  const frameId = typeof payload.localFrameId === 'string' && payload.localFrameId.trim().length > 0
    ? payload.localFrameId.trim()
    : (typeof payload.frameOfReferenceUid === 'string' && payload.frameOfReferenceUid.trim().length > 0
        ? payload.frameOfReferenceUid.trim()
        : 'patient-lps')

  return {
    grid: { ...grid, dtype },
    dtype,
    byteOffset,
    assetId,
    frameId,
    defaultSlope,
    defaultIntercept,
    sliceRescale,
    modality,
    intensityUnit,
    recommendedWindowWidth: typeof displayWindow?.recommendedWindowWidth === 'number' ? displayWindow.recommendedWindowWidth : undefined,
    recommendedWindowLevel: typeof displayWindow?.recommendedWindowLevel === 'number' ? displayWindow.recommendedWindowLevel : undefined,
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function base64ToBytes(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0)
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export interface CoreSegmentSummary {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly voxelCount: number
  readonly volumeMm3: number
  readonly volumeMl: number
}

export interface CoreDraftSummary {
  readonly draftId: string
  readonly artifactId: string
  readonly base: ArtifactRef
  readonly baseApproved: ArtifactRef | null
  readonly head: ArtifactRef
  readonly status: 'open' | 'submitted' | 'closed'
  readonly updatedAt?: string | undefined
}

export interface CoreReconstructSurfaceResult {
  readonly mesh: ArtifactRef
  readonly segmentId: string
  readonly label: string
  readonly isEmpty: boolean
  readonly cacheHit: boolean
  readonly vertexCount: number
  readonly triangleCount: number
  readonly surfaceAreaMm2: number
  readonly meshEnclosedVolumeMm3: number
  readonly sourceMaskVolumeMm3: number
  readonly sourceMaskVolumeMl: number
  readonly boundsLPS: readonly [number, number, number, number, number, number] | null
  readonly binaryGeometryAssetId: string | null
  readonly vtpAssetId: string | null
}

export interface CoreInspectedMesh extends CoreReconstructSurfaceResult {
  readonly sourceSegmentation: ArtifactRef | null
}

export interface CoreSpatialVolumeResult {
  readonly measurement: ArtifactRef | null
  readonly segments: ReadonlyArray<{
    readonly segmentId: string
    readonly label: string
    readonly voxelCount: number
    readonly volumeMm3: number
    readonly volumeMl: number
    readonly voxelVolumeMm3: number
  }>
}

export interface CoreAiModelEntry {
  readonly id: string
  readonly displayName: string
  readonly organLabel: string
  readonly modality: string
  readonly category: string
  readonly enabled: boolean
  readonly isDefault: boolean
  readonly weightsReady: boolean
  readonly runtimeReady: boolean
  readonly description: string
}

export interface CoreAiModelsState {
  readonly config: {
    readonly defaultModelId: string
    readonly backend: 'totalsegmentator' | 'heuristic-smoke' | 'http' | 'external-cli' | 'interactive-prompt'
    readonly device: 'auto' | 'gpu' | 'cpu'
    readonly autoReconstruct3d: boolean
    readonly gpuConcurrencyLimit: number
    readonly modelEndpoint: string | null
  }
  readonly runtime: {
    readonly torchInstalled: boolean
    readonly totalsegmentatorInstalled: boolean
    readonly cudaAvailable: boolean
    readonly gpuName: string | null
    readonly installAiHint: string
  }
  readonly backends: ReadonlyArray<{ readonly id: string; readonly label: string; readonly available: boolean }>
  readonly models: readonly CoreAiModelEntry[]
}

export interface CoreAiRunSegmentationResult {
  readonly segmentation: ArtifactRef | null
  readonly modelId: string
  readonly displayName: string
  readonly deviceUsed: string
  readonly segmentCount: number
  readonly nonEmptySegmentCount: number
  readonly durationMs: number
}

export interface CoreAiPrepareWeightsResult {
  readonly modelId: string
  readonly displayName: string
  readonly ready: boolean
  readonly verifiedAt: string | null
  readonly weightsSha256: string | null
  readonly datasets: ReadonlyArray<{
    readonly datasetId: string
    readonly ready: boolean
    readonly sha256: string | null
  }>
}

export interface CoreSpatialCommentReply {
  readonly replyId: string
  readonly message: string
  readonly authorId: string
  readonly createdAt: string
}

export interface CoreSpatialCommentItem {
  readonly commentId: string
  readonly message: string
  readonly status: 'open' | 'resolved'
  readonly authorId: string
  readonly createdAt: string
  readonly pointLPS: readonly [number, number, number]
  readonly segmentId?: string | undefined
  readonly replies?: readonly CoreSpatialCommentReply[] | undefined
}

export interface CoreHistoryDiffSegment {
  readonly segmentId: string
  readonly label: string
  readonly unchanged: boolean
  readonly addedVoxels: number
  readonly removedVoxels: number
}

export interface CoreSavedSceneViewport {
  readonly layout: 'mpr' | 'refine'
  readonly show3DPanel: boolean
  readonly activePlane: 'axial' | 'coronal' | 'sagittal'
  readonly crosshairVoxel: readonly [number, number, number]
  readonly zoom: number
  readonly pan: readonly [number, number]
  readonly windowWidth: number
  readonly windowLevel: number
  readonly showOverlay: boolean
  readonly selectedSegmentId: string | null
  readonly segmentAppearance: ReadonlyArray<{
    readonly segmentId: string
    readonly visible: boolean
    readonly opacity: number
  }>
}

export interface CoreSavedSceneItem {
  readonly scene: ArtifactRef
  readonly name: string
  readonly description: string | null
  readonly volumeRef: ArtifactRef
  readonly segmentationRef: ArtifactRef | null
  readonly viewport: CoreSavedSceneViewport
  readonly savedAt: string
}

export interface CoreWorkspaceEvent {
  readonly id: number | null
  readonly eventType: string
  readonly workspaceId: string | null
  readonly projectId: string | null
  readonly jobId: string | null
  readonly operationId: string | null
  readonly payload: Record<string, unknown>
}

export class SseStreamParser {
  #buffer = ''
  #eventName = ''
  #eventId = ''
  #dataLines: string[] = []

  feed(chunk: string): CoreWorkspaceEvent[] {
    this.#buffer += chunk.replace(/\r\n/g, '\n')
    const events: CoreWorkspaceEvent[] = []
    let newlineIdx = this.#buffer.indexOf('\n')
    while (newlineIdx !== -1) {
      const line = this.#buffer.slice(0, newlineIdx)
      this.#buffer = this.#buffer.slice(newlineIdx + 1)
      if (line.length === 0) {
        const flushed = this.#flushFrame()
        if (flushed) events.push(flushed)
      } else if (!line.startsWith(':')) {
        const colonIdx = line.indexOf(':')
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
        const rawVal = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
        const value = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal
        if (field === 'event') this.#eventName = value
        else if (field === 'id') this.#eventId = value
        else if (field === 'data') this.#dataLines.push(value)
      }
      newlineIdx = this.#buffer.indexOf('\n')
    }
    return events
  }

  #flushFrame(): CoreWorkspaceEvent | null {
    if (this.#dataLines.length === 0 && !this.#eventName) {
      this.#eventId = ''
      return null
    }
    const rawData = this.#dataLines.join('\n')
    const rawEvent = this.#eventName
    const rawId = this.#eventId
    this.#eventName = ''
    this.#eventId = ''
    this.#dataLines = []

    let parsed: z.infer<typeof wireSsePayloadSchema> = {}
    let rawRecord: Record<string, unknown> = {}
    if (rawData.trim().length > 0) {
      try {
        const obj = JSON.parse(rawData)
        const checked = wireSsePayloadSchema.safeParse(obj)
        if (checked.success) {
          parsed = checked.data
          rawRecord = checked.data
        }
      } catch {
        rawRecord = { raw: rawData }
      }
    }
    const parsedId = rawId.trim().length > 0 && /^\d+$/.test(rawId.trim())
      ? Number(rawId.trim())
      : (parsed.sequence ?? null)
    const eventType = rawEvent || parsed.eventType || 'message'
    return {
      id: parsedId,
      eventType,
      workspaceId: parsed.workspaceId ?? null,
      projectId: parsed.projectId ?? null,
      jobId: parsed.jobId ?? null,
      operationId: parsed.operationId ?? null,
      payload: parsed.payload ?? rawRecord,
    }
  }
}

export interface CoreReviewRequestItem {
  readonly reviewId: string
  readonly draftId: string
  readonly artifactId: string
  readonly status: 'pending' | 'approved' | 'rejected'
  readonly base: ArtifactRef
  readonly baseApproved: ArtifactRef | null
  readonly candidate: ArtifactRef
  readonly comparisonBaseline: ArtifactRef
  readonly contentHash: string
  readonly validationId: string
  readonly submittedBy: string
  readonly submittedAt: string
  readonly note?: string | undefined
  readonly decisionReason?: string | null | undefined
  readonly summary: {
    readonly changedSegmentCount: number
    readonly totalAddedVoxels: number
    readonly totalRemovedVoxels: number
    readonly netVolumeDeltaMl: number
    readonly changedSlicesCount: number
  }
}

export interface CoreResearchRunItem {
  readonly runId: string
  readonly status: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt?: string | undefined
}

export interface CoreRunReplaySnapshot {
  readonly runId: string
  readonly readOnly: boolean
  readonly runStatus: string
  readonly engineVersion: string
  readonly algorithmVersion: string
  readonly manifestRef: ArtifactRef | null
  readonly steps: ReadonlyArray<{ readonly stepId: string; readonly operationId: string; readonly status: string }>
}

export interface CoreMorphologyResult {
  readonly segmentation: ArtifactRef
  readonly head: ArtifactRef | null
  readonly changed: boolean
  readonly addedVoxelCount: number
  readonly removedVoxelCount: number
  readonly voxelCountAfter: number
}

export interface CoreFilterIslandsResult {
  readonly segmentation: ArtifactRef
  readonly head: ArtifactRef | null
  readonly changed: boolean
  readonly keptComponentCount: number
  readonly removedComponentCount: number
  readonly voxelCountAfter: number
}

export interface CoreInterpolateResult {
  readonly segmentation: ArtifactRef
  readonly head: ArtifactRef | null
  readonly changed: boolean
  readonly interpolatedSliceCount: number
  readonly addedVoxelCount: number
}

export interface CoreRegionGrowResult {
  readonly segmentation: ArtifactRef
  readonly head: ArtifactRef | null
  readonly changed: boolean
  readonly grownVoxelCount: number
  readonly grownVolumeMl: number
}

export interface CoreConnectedComponentItem {
  readonly componentId: string
  readonly rank: number
  readonly voxelCount: number
  readonly volumeMm3: number
  readonly volumeMl: number
  readonly centroidLPS: readonly [number, number, number]
}

export interface CoreComponentsResult {
  readonly measurement: ArtifactRef | null
  readonly totalComponentCount: number
  readonly filteredComponentCount: number
  readonly components: readonly CoreConnectedComponentItem[]
}

export interface CoreCompareGridsResult {
  readonly relation: string
  readonly sameDimensions: boolean
  readonly sameVoxelToWorld: boolean
  readonly requiresResample: boolean
  readonly requiresExplicitFrameTransform: boolean
  readonly explanation: string
}

export interface CoreRegisterVolumesResult {
  readonly registration: ArtifactRef
  readonly transformType: 'rigid' | 'affine'
  readonly finalMetricValue: number | null
  readonly iterations: number
  readonly inverseRoundTripMaxErrorMm: number
}

export interface CoreImportFlirtResult {
  readonly registration: ArtifactRef
  readonly transformType: 'rigid' | 'affine'
  readonly determinantMovingToFixed: number | null
  readonly inverseRoundTripMaxErrorMm: number
}

export interface CoreResampleResult {
  readonly output: ArtifactRef
  readonly outputKind: 'volume' | 'segmentation'
}

export interface CoreSurfaceDistanceResult {
  readonly measurement: ArtifactRef | null
  readonly distanceMm: number
  readonly pointA: readonly [number, number, number]
  readonly pointB: readonly [number, number, number]
  readonly surfacesIntersect: boolean | null
  readonly approximationMode: 'exact-continuous-triangle' | 'vertex-sampled-approx'
}

export interface CoreVascularTerritoryEntry {
  readonly vesselSegmentId: string
  readonly vesselLabel: string
  readonly territorySegmentId: string
  readonly territoryLabel: string
  readonly volumeMl: number
  readonly fractionOfOrgan: number
}

export interface CoreVascularTerritoryResult {
  readonly territorySegmentation: ArtifactRef
  readonly measurement: ArtifactRef | null
  readonly organVolumeMl: number
  readonly conserved: boolean
  readonly territories: readonly CoreVascularTerritoryEntry[]
}

export interface CoreReadMaskOutput {
  readonly empty: boolean
  readonly encoding: 'u8-base64' | 'bitpack-base64'
  readonly rowStrideBytes: number
  readonly rawBytes: Uint8Array
}

export function sanitizeUploadFileName(rawName: string, fallback = 'file.bin'): string {
  const base = rawName.split(/[/\\]/).pop()?.trim() ?? ''
  let filtered = ''
  for (const ch of base) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f || '<>:"|?*'.includes(ch)) {
      filtered += '_'
    } else {
      filtered += ch
    }
  }
  const cleaned = filtered
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 200)
  return cleaned.length > 0 ? cleaned : fallback
}

export function extractArtifactRefFromUnknown(raw: unknown): ArtifactRef | null {
  const rec = asRecord(raw)
  if (!rec) return null
  if (typeof rec.id === 'string' && typeof rec.revision === 'number' && Number.isSafeInteger(rec.revision)) {
    return { id: rec.id, revision: rec.revision }
  }
  return null
}

function parseReviewRecord(rec: Record<string, unknown> | null): CoreReviewRequestItem | null {
  if (!rec || typeof rec.reviewId !== 'string') return null
  const base = extractArtifactRefFromUnknown(rec.base)
  const candidate = extractArtifactRefFromUnknown(rec.candidate)
  if (!base || !candidate) return null
  const comparisonBaseline = extractArtifactRefFromUnknown(rec.comparisonBaseline) ?? base
  const summaryRec = asRecord(rec.summary) ?? {}
  const status = rec.status === 'approved' || rec.status === 'rejected' ? rec.status : 'pending'
  return {
    reviewId: rec.reviewId,
    draftId: typeof rec.draftId === 'string' ? rec.draftId : '',
    artifactId: typeof rec.artifactId === 'string' ? rec.artifactId : candidate.id,
    status,
    base,
    baseApproved: extractArtifactRefFromUnknown(rec.baseApproved),
    candidate,
    comparisonBaseline,
    contentHash: typeof rec.contentHash === 'string' ? rec.contentHash : '',
    validationId: typeof rec.validationId === 'string' ? rec.validationId : '',
    submittedBy: typeof rec.submittedBy === 'string' ? rec.submittedBy : 'researcher',
    submittedAt: typeof rec.submittedAt === 'string' ? rec.submittedAt : '',
    note: typeof rec.note === 'string' ? rec.note : undefined,
    decisionReason: typeof rec.decisionReason === 'string' ? rec.decisionReason : null,
    summary: {
      changedSegmentCount: typeof summaryRec.changedSegmentCount === 'number' ? summaryRec.changedSegmentCount : 0,
      totalAddedVoxels: typeof summaryRec.totalAddedVoxels === 'number' ? summaryRec.totalAddedVoxels : 0,
      totalRemovedVoxels: typeof summaryRec.totalRemovedVoxels === 'number' ? summaryRec.totalRemovedVoxels : 0,
      netVolumeDeltaMl: typeof summaryRec.netVolumeDeltaMl === 'number' ? summaryRec.netVolumeDeltaMl : 0,
      changedSlicesCount: Array.isArray(summaryRec.changedSlices) ? summaryRec.changedSlices.length : 0,
    },
  }
}

function parseAiModelsState(data: Record<string, unknown>): CoreAiModelsState {
  const cfg = asRecord(data.config) ?? {}
  const rt = asRecord(data.runtime) ?? {}
  const rawBackends = Array.isArray(data.backends) ? data.backends : []
  const rawModels = Array.isArray(data.models) ? data.models : []
  const backendVal = cfg.backend
  const backend = backendVal === 'totalsegmentator' || backendVal === 'heuristic-smoke' || backendVal === 'http' || backendVal === 'external-cli' || backendVal === 'interactive-prompt'
    ? backendVal
    : 'totalsegmentator'
  const deviceVal = cfg.device
  const device = deviceVal === 'gpu' || deviceVal === 'cpu' ? deviceVal : 'auto'

  const backends: Array<{ readonly id: string; readonly label: string; readonly available: boolean }> = []
  for (const item of rawBackends) {
    const rec = asRecord(item)
    if (!rec || typeof rec.id !== 'string') continue
    backends.push({
      id: rec.id,
      label: typeof rec.label === 'string' ? rec.label : rec.id,
      available: Boolean(rec.available),
    })
  }

  const models: CoreAiModelEntry[] = []
  for (const item of rawModels) {
    const rec = asRecord(item)
    if (!rec || typeof rec.id !== 'string') continue
    models.push({
      id: rec.id,
      displayName: typeof rec.displayName === 'string' ? rec.displayName : (typeof rec.label === 'string' ? rec.label : rec.id),
      organLabel: typeof rec.organLabel === 'string' ? rec.organLabel : '',
      modality: typeof rec.modality === 'string' ? rec.modality : 'CT',
      category: typeof rec.category === 'string' ? rec.category : 'general',
      enabled: rec.enabled !== false,
      isDefault: Boolean(rec.isDefault),
      weightsReady: Boolean(rec.weightsReady),
      runtimeReady: Boolean(rec.runtimeReady),
      description: typeof rec.description === 'string' ? rec.description : '',
    })
  }

  return {
    config: {
      defaultModelId: typeof cfg.defaultModelId === 'string' ? cfg.defaultModelId : (models[0]?.id ?? ''),
      backend,
      device,
      autoReconstruct3d: Boolean(cfg.autoReconstruct3d),
      gpuConcurrencyLimit: typeof cfg.gpuConcurrencyLimit === 'number' ? cfg.gpuConcurrencyLimit : 1,
      modelEndpoint: typeof cfg.modelEndpoint === 'string' && cfg.modelEndpoint.trim().length > 0
        ? cfg.modelEndpoint.trim()
        : null,
    },
    runtime: {
      torchInstalled: Boolean(rt.torchInstalled),
      totalsegmentatorInstalled: Boolean(rt.totalsegmentatorInstalled),
      cudaAvailable: Boolean(rt.cudaAvailable),
      gpuName: typeof rt.gpuName === 'string' ? rt.gpuName : null,
      installAiHint: typeof rt.installAiHint === 'string' ? rt.installAiHint : '',
    },
    backends,
    models,
  }
}

export class MedicalSpatialCoreClient {
  readonly basePath: string
  readonly workspaceId: string
  readonly practitionerRoleId?: string | null | undefined
  #sseConnected = false
  readonly #jobWakeups = new Map<string, Set<() => void>>()

  constructor(options: {
    readonly coreProxyBasePath: string
    readonly workspaceId: string
    readonly practitionerRoleId?: string | null | undefined
  }) {
    this.basePath = options.coreProxyBasePath.replace(/\/$/, '')
    this.workspaceId = options.workspaceId
    this.practitionerRoleId = options.practitionerRoleId
  }

  #notifyJobWakeup(jobId: string): void {
    const listeners = this.#jobWakeups.get(jobId)
    if (!listeners) return
    for (const cb of Array.from(listeners)) {
      cb()
    }
  }

  #waitForJobTick(jobId: string, fallbackMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve()
        return
      }
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        const set = this.#jobWakeups.get(jobId)
        if (set) {
          set.delete(done)
          if (set.size === 0) this.#jobWakeups.delete(jobId)
        }
        resolve()
      }
      const timer = globalThis.setTimeout(done, fallbackMs)
      signal?.addEventListener('abort', done, { once: true })
      let set = this.#jobWakeups.get(jobId)
      if (!set) {
        set = new Set()
        this.#jobWakeups.set(jobId, set)
      }
      set.add(done)
    })
  }

  #buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra)
    const roleHeader = buildPractitionerRoleHeader(this.practitionerRoleId)
    for (const [k, v] of Object.entries(roleHeader)) {
      headers.set(k, v)
    }
    return headers
  }

  async requestJson(
    corePath: string,
    init: {
      readonly method?: 'GET' | 'POST'
      readonly body?: unknown
      readonly headers?: Record<string, string>
      readonly signal?: AbortSignal | undefined
    } = {},
  ): Promise<z.infer<typeof coreEnvelopeSchema>> {
    const method = init.method ?? 'GET'
    const headers = this.#buildHeaders({
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    })
    const response = await fetch(`${this.basePath}${corePath}`, {
      method,
      credentials: 'include',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    })
    const raw = await response.json().catch(() => null)
    const parsed = coreEnvelopeSchema.safeParse(raw)
    if (!response.ok || !parsed.success || parsed.data.ok === false) {
      const errObj = parsed.success ? parsed.data.error : asRecord(asRecord(raw)?.error)
      const code = typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`
      const msg = typeof errObj?.message === 'string' ? errObj.message : `三维核心请求失败（HTTP ${response.status}）`
      const retryable = Boolean(errObj?.retryable)
      throw new MedicalSpatialCoreClientError(code, msg, response.status, retryable)
    }
    return parsed.data
  }

  async execOp(
    operationId: string,
    options: {
      readonly projectId?: string | undefined
      readonly idempotencyKey?: string | undefined
      readonly input?: Record<string, unknown> | undefined
      readonly signal?: AbortSignal | undefined
    } = {},
  ): Promise<z.infer<typeof coreEnvelopeSchema>> {
    return this.requestJson(`/v1/operations/${encodeURIComponent(operationId)}`, {
      method: 'POST',
      body: {
        workspaceId: this.workspaceId,
        ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
        ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
        input: options.input ?? {},
      },
      signal: options.signal,
    })
  }

  async waitForJob(
    jobId: string,
    options: {
      readonly signal?: AbortSignal | undefined
      readonly timeoutMs?: number | undefined
      readonly onProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
    } = {},
  ): Promise<CoreJobSnapshot> {
    const deadline = Date.now() + (options.timeoutMs ?? 180_000)
    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const env = await this.requestJson(
        `/v1/jobs/${encodeURIComponent(jobId)}?workspaceId=${encodeURIComponent(this.workspaceId)}`,
        { method: 'GET', signal: options.signal },
      )
      const parsed = coreJobSchema.safeParse(env.data ?? env)
      if (!parsed.success) {
        throw new MedicalSpatialCoreClientError('INVALID_JOB', '任务状态格式异常。', 502)
      }
      const rawProgress = parsed.data.progress
      const progressFraction = typeof rawProgress === 'number'
        ? (rawProgress > 1 ? rawProgress / 100 : rawProgress)
        : (rawProgress && typeof rawProgress === 'object' && typeof rawProgress.percent === 'number'
            ? rawProgress.percent / 100
            : undefined)
      const stage = typeof parsed.data.stage === 'string'
        ? parsed.data.stage
        : (rawProgress && typeof rawProgress === 'object'
            ? (rawProgress.message ?? rawProgress.phase)
            : undefined)
      const snapshot: CoreJobSnapshot = {
        status: parsed.data.status,
        progress: progressFraction,
        stage,
        result: parsed.data.result,
        errorMessage: typeof parsed.data.error?.message === 'string' ? parsed.data.error.message : undefined,
      }
      options.onProgress?.(snapshot)
      if (snapshot.status === 'succeeded') return snapshot
      if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
        throw new MedicalSpatialCoreClientError(
          parsed.data.error?.code ?? 'JOB_FAILED',
          snapshot.errorMessage ?? `三维计算任务结束（${snapshot.status}）`,
          500,
        )
      }
      await this.#waitForJobTick(jobId, this.#sseConnected ? 2_000 : 120, options.signal)
    }
    throw new MedicalSpatialCoreClientError('JOB_TIMEOUT', '三维计算任务超时。', 504, true)
  }

  async cancelJob(jobId: string): Promise<void> {
    await this.requestJson(`/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: { workspaceId: this.workspaceId },
    })
  }

  async getHealth(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const env = await this.requestJson('/v1/health', { method: 'GET', signal })
    return asRecord(env.data) ?? asRecord(env) ?? {}
  }

  async recoverWorker(): Promise<Record<string, unknown>> {
    const env = await this.requestJson('/v1/worker/recover', {
      method: 'POST',
      body: { workspaceId: this.workspaceId },
    })
    return asRecord(env.data) ?? {}
  }

  async listProjects(signal?: AbortSignal): Promise<CoreProjectSummary[]> {
    const env = await this.execOp('project.list', { input: { limit: 200 }, signal })
    const data = asRecord(env.data)
    const items = Array.isArray(data?.items) ? data.items : []
    const projects: CoreProjectSummary[] = []
    for (const item of items) {
      const rec = asRecord(item)
      if (!rec || typeof rec.projectId !== 'string') continue
      projects.push({
        projectId: rec.projectId,
        name: typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name : rec.projectId,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : undefined,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined,
        artifactCount: typeof rec.artifactCount === 'number' ? rec.artifactCount : undefined,
      })
    }
    return projects
  }

  async createProject(projectId: string, name: string): Promise<CoreProjectSummary> {
    const env = await this.execOp('project.create', {
      idempotencyKey: `clinmesh-proj-create-${projectId}-${Date.now()}`,
      input: { projectId, name },
    })
    const data = asRecord(env.data)
    return {
      projectId: typeof data?.projectId === 'string' ? data.projectId : projectId,
      name: typeof data?.name === 'string' ? data.name : name,
    }
  }

  async inspectProject(projectId: string, signal?: AbortSignal): Promise<{
    readonly project: CoreProjectSummary
    readonly artifacts: CoreArtifactSummary[]
  }> {
    const env = await this.execOp('project.inspect', { projectId, input: {}, signal })
    const data = asRecord(env.data)
    const projRec = asRecord(data?.project)
    const rawArtifacts = Array.isArray(data?.artifacts) ? data.artifacts : []
    const artifacts: CoreArtifactSummary[] = []
    for (const entry of rawArtifacts) {
      const rec = asRecord(entry)
      const art = asRecord(rec?.artifact)
      const pinned = asRecord(rec?.pinnedRef)
      const id = typeof pinned?.id === 'string' ? pinned.id : (typeof art?.id === 'string' ? art.id : null)
      const rev = typeof pinned?.revision === 'number'
        ? pinned.revision
        : (typeof art?.latestRevision === 'number' ? art.latestRevision : 1)
      const kind = typeof art?.kind === 'string' ? art.kind : 'unknown'
      if (!id) continue
      artifacts.push({
        id,
        kind,
        name: typeof art?.name === 'string' ? art.name : undefined,
        latestRevision: rev,
        pinnedRef: { id, revision: rev },
        createdAt: typeof art?.createdAt === 'string' ? art.createdAt : undefined,
        updatedAt: typeof art?.updatedAt === 'string' ? art.updatedAt : undefined,
        payload: asRecord(rec?.payload) ?? undefined,
      })
    }
    return {
      project: {
        projectId: typeof projRec?.projectId === 'string' ? projRec.projectId : projectId,
        name: typeof projRec?.name === 'string' ? projRec.name : projectId,
        createdAt: typeof projRec?.createdAt === 'string' ? projRec.createdAt : undefined,
        updatedAt: typeof projRec?.updatedAt === 'string' ? projRec.updatedAt : undefined,
        artifactCount: artifacts.length,
      },
      artifacts,
    }
  }

  async getArtifactRevision(
    artifactId: string,
    revision: number,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<CoreArtifactRevisionDetail> {
    const query = new URLSearchParams({ workspaceId: this.workspaceId, projectId })
    const env = await this.requestJson(
      `/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${revision}?${query.toString()}`,
      { method: 'GET', signal },
    )
    const data = asRecord(env.data)
    const artifactRec = asRecord(data?.artifact)
    const revRec = asRecord(data?.revision)
    const payload = asRecord(revRec?.payload) ?? {}
    const rawBindings = Array.isArray(revRec?.assetBindings) ? revRec.assetBindings : []
    const assetBindings = rawBindings
      .map((entry) => {
        const b = asRecord(entry)
        const a = asRecord(b?.asset)
        const assetId = typeof a?.assetId === 'string' ? a.assetId : (typeof b?.assetId === 'string' ? b.assetId : null)
        if (!assetId) return null
        return {
          role: typeof b?.role === 'string' ? b.role : 'data',
          asset: {
            assetId,
            mediaType: typeof a?.mediaType === 'string' ? a.mediaType : undefined,
            byteLength: typeof a?.byteLength === 'number' ? a.byteLength : undefined,
          },
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
    const rawAssets = Array.isArray(data?.assets) ? data.assets : []
    const assets = rawAssets
      .map((entry) => {
        const a = asRecord(entry)
        if (!a || typeof a.assetId !== 'string') return null
        return {
          assetId: a.assetId,
          mediaType: typeof a.mediaType === 'string' ? a.mediaType : undefined,
          byteLength: typeof a.byteLength === 'number' ? a.byteLength : undefined,
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
    return {
      artifact: {
        id: typeof artifactRec?.id === 'string' ? artifactRec.id : artifactId,
        kind: typeof artifactRec?.kind === 'string' ? artifactRec.kind : 'unknown',
        name: typeof artifactRec?.name === 'string' ? artifactRec.name : undefined,
      },
      revision: {
        revision: typeof revRec?.revision === 'number' ? revRec.revision : revision,
        payload,
        assetBindings,
      },
      assets,
    }
  }

  async readAsset(
    assetId: string,
    options: {
      readonly projectId?: string | undefined
      readonly range?: { readonly start: number; readonly end: number } | undefined
      readonly signal?: AbortSignal | undefined
    } = {},
  ): Promise<CoreAssetReadResult> {
    const query = new URLSearchParams({ workspaceId: this.workspaceId })
    if (options.projectId) query.set('projectId', options.projectId)
    const headers = this.#buildHeaders(
      options.range === undefined ? undefined : { Range: `bytes=${options.range.start}-${options.range.end}` },
    )
    const response = await fetch(`${this.basePath}/v1/assets/${encodeURIComponent(assetId)}?${query.toString()}`, {
      method: 'GET',
      credentials: 'include',
      headers,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) {
      throw new MedicalSpatialCoreClientError('ASSET_READ_FAILED', `读取影像资产失败（HTTP ${response.status}）`, response.status)
    }
    const buffer = await response.arrayBuffer()
    return {
      bytes: new Uint8Array(buffer),
      byteLength: buffer.byteLength,
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      contentRange: response.headers.get('content-range'),
    }
  }

  async createUploadSession(projectId: string): Promise<string> {
    const env = await this.requestJson('/v1/uploads', {
      method: 'POST',
      body: { workspaceId: this.workspaceId, projectId },
    })
    const uploadSessionId = asRecord(env.data)?.uploadSessionId
    if (typeof uploadSessionId !== 'string' || uploadSessionId.length === 0) {
      throw new MedicalSpatialCoreClientError('UPLOAD_SESSION_FAILED', '无法创建上传会话。', 500)
    }
    return uploadSessionId
  }

  async stageUploadFile(
    uploadSessionId: string,
    fileName: string,
    bytes: Uint8Array,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = new URLSearchParams({
      workspaceId: this.workspaceId,
      projectId,
      fileName,
    })
    const headers = this.#buildHeaders({
      'Content-Type': 'application/octet-stream',
      'X-MS-File-Name': fileName,
      'X-MS-Workspace-Id': this.workspaceId,
      'X-MS-Project-Id': projectId,
    })
    const url = `${this.basePath}/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?${query.toString()}`
    const maxAttempts = 6
    const baseDelayMs = 60

    const sleepAbortable = (ms: number): Promise<void> => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
        return
      }
      const onAbort = () => {
        globalThis.clearTimeout(timer)
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      const timer = globalThis.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: new Uint8Array(bytes),
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (error) {
        if (signal?.aborted || attempt + 1 >= maxAttempts) {
          throw error
        }
        await sleepAbortable(Math.min(1_000, baseDelayMs * (2 ** attempt)))
        continue
      }

      if (response.ok) return

      const raw = await response.json().catch(() => null)
      const parsed = coreEnvelopeSchema.safeParse(raw)
      const err = parsed.success ? parsed.data.error : null
      const retryable = err?.retryable === true
        || response.status >= 500
        || response.status === 408
        || response.status === 429

      if (retryable && !signal?.aborted && attempt + 1 < maxAttempts) {
        await sleepAbortable(Math.min(1_000, baseDelayMs * (2 ** attempt)))
        continue
      }

      throw new MedicalSpatialCoreClientError(
        err?.code ?? 'UPLOAD_STAGE_FAILED',
        err?.message ?? `上传文件失败（HTTP ${response.status}）`,
        response.status,
        retryable,
      )
    }
  }

  async runOpAndWait(
    operationId: string,
    options: {
      readonly projectId?: string | undefined
      readonly idempotencyKey?: string | undefined
      readonly input?: Record<string, unknown> | undefined
      readonly signal?: AbortSignal | undefined
      readonly timeoutMs?: number | undefined
      readonly onJobId?: ((jobId: string) => void) | undefined
      readonly onProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
    } = {},
  ): Promise<Record<string, unknown>> {
    const env = await this.execOp(operationId, options)
    const jobId = typeof env.jobId === 'string' && env.jobId.length > 0
      ? env.jobId
      : (typeof asRecord(env.data)?.jobId === 'string' ? asRecord(env.data)!.jobId as string : null)
    if (jobId) {
      options.onJobId?.(jobId)
      const job = await this.waitForJob(jobId, {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        onProgress: options.onProgress,
      })
      return asRecord(job.result) ?? {}
    }
    return asRecord(env.data) ?? {}
  }

  async importDicomFiles(options: {
    readonly projectId: string
    readonly files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>
    readonly studyName?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onStageProgress?: ((staged: number, total: number) => void) | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<{ readonly volumeRef: ArtifactRef | null; readonly raw: Record<string, unknown> }> {
    const uploadSessionId = await this.createUploadSession(options.projectId)
    for (let i = 0; i < options.files.length; i += 1) {
      const f = options.files[i]!
      const safeName = sanitizeUploadFileName(f.name, `slice_${String(i + 1).padStart(4, '0')}.dcm`)
      await this.stageUploadFile(uploadSessionId, safeName, f.bytes, options.projectId, options.signal)
      options.onStageProgress?.(i + 1, options.files.length)
    }
    const raw = await this.runOpAndWait('study.import', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-dicom-import-${uploadSessionId}`,
      input: {
        source: { kind: 'uploadSession', uploadSessionId },
        ...(options.studyName?.trim() ? { name: options.studyName.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const volumeRef = extractArtifactRefFromUnknown(raw.volume) ?? extractArtifactRefFromUnknown(raw.volumeRef)
    return { volumeRef, raw }
  }

  async importNiftiVolume(options: {
    readonly projectId: string
    readonly fileName: string
    readonly bytes: Uint8Array
    readonly name?: string | undefined
    readonly modality?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<{ readonly volumeRef: ArtifactRef | null; readonly raw: Record<string, unknown> }> {
    const uploadSessionId = await this.createUploadSession(options.projectId)
    const safeName = sanitizeUploadFileName(options.fileName, 'volume.nii.gz')
    await this.stageUploadFile(uploadSessionId, safeName, options.bytes, options.projectId, options.signal)
    const raw = await this.runOpAndWait('nifti.importVolume', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-nifti-vol-${uploadSessionId}`,
      input: {
        source: { kind: 'upload', uploadId: uploadSessionId, fileName: safeName },
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
        ...(options.modality?.trim() ? { modality: options.modality.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const volumeRef = extractArtifactRefFromUnknown(raw.volume)
    return { volumeRef, raw }
  }

  async importNiftiMask(options: {
    readonly projectId: string
    readonly referenceVolume: ArtifactRef
    readonly fileName: string
    readonly bytes: Uint8Array
    readonly segmentId: string
    readonly segmentLabel: string
    readonly segmentationName?: string | undefined
    readonly labelValue?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<{ readonly segmentationRef: ArtifactRef | null; readonly raw: Record<string, unknown> }> {
    const uploadSessionId = await this.createUploadSession(options.projectId)
    const safeName = sanitizeUploadFileName(options.fileName, 'mask.nii.gz')
    await this.stageUploadFile(uploadSessionId, safeName, options.bytes, options.projectId, options.signal)
    const raw = await this.runOpAndWait('nifti.importMask', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-nifti-mask-${uploadSessionId}`,
      input: {
        referenceVolume: options.referenceVolume,
        source: { kind: 'upload', uploadId: uploadSessionId, fileName: safeName },
        segments: [
          {
            segmentId: options.segmentId,
            label: options.segmentLabel,
            fileName: safeName,
            ...(options.labelValue !== undefined ? { labelValue: options.labelValue } : {}),
          },
        ],
        ...(options.segmentationName?.trim() ? { name: options.segmentationName.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const segmentationRef = extractArtifactRefFromUnknown(raw.segmentation)
    return { segmentationRef, raw }
  }

  async importDicomSeg(options: {
    readonly projectId: string
    readonly volume: ArtifactRef
    readonly fileName: string
    readonly bytes: Uint8Array
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<{ readonly segmentationRef: ArtifactRef | null; readonly raw: Record<string, unknown> }> {
    const uploadSessionId = await this.createUploadSession(options.projectId)
    const safeName = sanitizeUploadFileName(options.fileName, 'seg.dcm')
    await this.stageUploadFile(uploadSessionId, safeName, options.bytes, options.projectId, options.signal)
    const raw = await this.runOpAndWait('segmentation.import', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-seg-import-${uploadSessionId}`,
      input: {
        volume: options.volume,
        source: { kind: 'uploadSession', uploadSessionId, fileName: safeName },
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const segmentationRef = extractArtifactRefFromUnknown(raw.segmentation)
    return { segmentationRef, raw }
  }

  async exportProjectArchive(projectId: string, signal?: AbortSignal): Promise<{ readonly blob: Blob; readonly fileName: string }> {
    const data = await this.runOpAndWait('project.export', {
      projectId,
      idempotencyKey: `clinmesh-proj-export-${projectId}-${Date.now()}`,
      input: {},
      signal,
    })
    const pkgAsset = asRecord(data.packageAsset)
    const assetId = typeof pkgAsset?.assetId === 'string' ? pkgAsset.assetId : null
    if (!assetId) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '项目包导出未返回归档资产编号。', 500)
    }
    const fileName = typeof data.packageFileName === 'string' && data.packageFileName.length > 0
      ? data.packageFileName
      : `${projectId}.msproj.tar`
    const downloaded = await this.readAsset(assetId, { projectId, signal })
    return {
      blob: new Blob([new Uint8Array(downloaded.bytes)], { type: 'application/x-tar' }),
      fileName,
    }
  }

  async importProjectArchive(options: {
    readonly bytes: Uint8Array
    readonly projectId?: string | undefined
    readonly projectName?: string | undefined
    readonly duplicateStrategy?: 'prompt' | 'create_new_copy' | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly projectId: string; readonly projectName: string; readonly raw: Record<string, unknown> }> {
    const query = new URLSearchParams({
      workspaceId: this.workspaceId,
      duplicateStrategy: options.duplicateStrategy ?? 'create_new_copy',
    })
    if (options.projectId?.trim()) query.set('projectId', options.projectId.trim())
    if (options.projectName?.trim()) query.set('projectName', options.projectName.trim())

    const headers = this.#buildHeaders({
      Accept: 'application/json',
      'Content-Type': 'application/x-tar',
      'Idempotency-Key': `clinmesh-proj-import-${Date.now()}`,
      'X-MS-Workspace-Id': this.workspaceId,
      'X-MS-Duplicate-Strategy': options.duplicateStrategy ?? 'create_new_copy',
      ...(options.projectId?.trim() ? { 'X-MS-Project-Id': options.projectId.trim() } : {}),
      ...(options.projectName?.trim() ? { 'X-MS-Project-Name': options.projectName.trim() } : {}),
    })

    const response = await fetch(`${this.basePath}/v1/projects/import?${query.toString()}`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: new Uint8Array(options.bytes),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const parsedJson = await response.json().catch(() => null)
    const env = coreEnvelopeSchema.safeParse(parsedJson)
    if (!response.ok || !env.success || env.data.ok === false) {
      const errObj = env.success ? env.data.error : asRecord(asRecord(parsedJson)?.error)
      throw new MedicalSpatialCoreClientError(
        typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`,
        typeof errObj?.message === 'string' ? errObj.message : `项目归档包导入失败（HTTP ${response.status}）`,
        response.status,
        Boolean(errObj?.retryable),
      )
    }

    let raw = asRecord(env.data.data) ?? {}
    const jobId = typeof env.data.jobId === 'string' && env.data.jobId.length > 0
      ? env.data.jobId
      : (typeof raw.jobId === 'string' ? raw.jobId : null)
    if (jobId) {
      const job = await this.waitForJob(jobId, { signal: options.signal })
      raw = asRecord(job.result) ?? {}
    }

    return {
      projectId: typeof raw.projectId === 'string' ? raw.projectId : (options.projectId ?? 'imported-project'),
      projectName: typeof raw.projectName === 'string' ? raw.projectName : (options.projectName ?? '导入项目'),
      raw,
    }
  }

  async readSegmentationMask(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly segmentId: string
    readonly zSlice?: number | undefined
    readonly zRange?: readonly [number, number] | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<CoreReadMaskOutput> {
    const env = await this.execOp('segmentation.readMask', {
      projectId: options.projectId,
      input: {
        segmentation: options.segmentation,
        segmentId: options.segmentId,
        ...(options.zSlice !== undefined ? { zSlice: options.zSlice } : {}),
        ...(options.zRange !== undefined ? { zRange: [options.zRange[0], options.zRange[1]] } : {}),
      },
      signal: options.signal,
    })
    const data = asRecord(env.data) ?? {}
    const empty = Boolean(data.empty)
    const encoding = data.encoding === 'u8-base64' ? 'u8-base64' : 'bitpack-base64'
    const rowStrideBytes = typeof data.rowStrideBytes === 'number' ? data.rowStrideBytes : 0
    const dataBase64 = typeof data.dataBase64 === 'string' ? data.dataBase64 : ''
    return {
      empty,
      encoding,
      rowStrideBytes,
      rawBytes: empty ? new Uint8Array(0) : base64ToBytes(dataBase64),
    }
  }

  async inspectSegmentation(
    projectId: string,
    segmentation: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<{
    readonly targetVolume: ArtifactRef | null
    readonly approvedHead: ArtifactRef | null
    readonly segments: CoreSegmentSummary[]
  }> {
    const env = await this.execOp('segmentation.inspect', {
      projectId,
      input: { segmentation },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawSegs = Array.isArray(data.segments) ? data.segments : []
    const segments: CoreSegmentSummary[] = []
    for (const entry of rawSegs) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.segmentId !== 'string') continue
      segments.push({
        segmentId: rec.segmentId,
        segmentNumber: typeof rec.segmentNumber === 'number' ? rec.segmentNumber : segments.length + 1,
        label: typeof rec.label === 'string' && rec.label.length > 0 ? rec.label : rec.segmentId,
        voxelCount: typeof rec.voxelCount === 'number' ? rec.voxelCount : 0,
        volumeMm3: typeof rec.volumeMm3 === 'number' ? rec.volumeMm3 : 0,
        volumeMl: typeof rec.volumeMl === 'number' ? rec.volumeMl : 0,
      })
    }
    return {
      targetVolume: extractArtifactRefFromUnknown(data.targetVolume) ?? extractArtifactRefFromUnknown(data.referenceVolume),
      approvedHead: extractArtifactRefFromUnknown(data.approvedHead),
      segments,
    }
  }

  async listDrafts(projectId: string, artifactId?: string, signal?: AbortSignal): Promise<CoreDraftSummary[]> {
    const env = await this.execOp('draft.list', {
      projectId,
      input: artifactId ? { artifactId } : {},
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const items = Array.isArray(data.items) ? data.items : []
    const drafts: CoreDraftSummary[] = []
    for (const entry of items) {
      const rec = asRecord(entry)
      const base = extractArtifactRefFromUnknown(rec?.base)
      const head = extractArtifactRefFromUnknown(rec?.head)
      if (!rec || typeof rec.draftId !== 'string' || typeof rec.artifactId !== 'string' || !base || !head) continue
      const status = rec.status === 'submitted' || rec.status === 'closed' ? rec.status : 'open'
      drafts.push({
        draftId: rec.draftId,
        artifactId: rec.artifactId,
        base,
        baseApproved: extractArtifactRefFromUnknown(rec.baseApproved),
        head,
        status,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined,
      })
    }
    return drafts
  }

  async createDraft(projectId: string, base: ArtifactRef): Promise<CoreDraftSummary> {
    const env = await this.execOp('draft.create', {
      projectId,
      idempotencyKey: `clinmesh-draft-create-${base.id}-${base.revision}-${Date.now()}`,
      input: { base },
    })
    const data = asRecord(env.data) ?? {}
    const draftRec = asRecord(data.draft) ?? data
    const draftId = typeof draftRec.draftId === 'string' ? draftRec.draftId : `draft-${Date.now()}`
    const head = extractArtifactRefFromUnknown(data.head) ?? extractArtifactRefFromUnknown(draftRec.head) ?? base
    const resolvedBase = extractArtifactRefFromUnknown(data.base) ?? extractArtifactRefFromUnknown(draftRec.base) ?? base
    return {
      draftId,
      artifactId: typeof draftRec.artifactId === 'string' ? draftRec.artifactId : base.id,
      base: resolvedBase,
      baseApproved: extractArtifactRefFromUnknown(data.baseApproved) ?? extractArtifactRefFromUnknown(draftRec.baseApproved),
      head,
      status: 'open',
      updatedAt: typeof draftRec.updatedAt === 'string' ? draftRec.updatedAt : undefined,
    }
  }

  async inspectDraft(projectId: string, draftId: string, signal?: AbortSignal): Promise<{
    readonly draft: CoreDraftSummary
    readonly segments: CoreSegmentSummary[]
    readonly editCount: number
  }> {
    const env = await this.execOp('draft.inspect', {
      projectId,
      input: { draftId },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const draftRec = asRecord(data.draft) ?? {}
    const base = extractArtifactRefFromUnknown(draftRec.base) ?? { id: String(draftRec.artifactId ?? ''), revision: 1 }
    const head = extractArtifactRefFromUnknown(draftRec.head) ?? base
    const status = draftRec.status === 'submitted' || draftRec.status === 'closed' ? draftRec.status : 'open'
    const rawSegs = Array.isArray(data.segmentSummary) ? data.segmentSummary : []
    const segments: CoreSegmentSummary[] = []
    for (const entry of rawSegs) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.segmentId !== 'string') continue
      segments.push({
        segmentId: rec.segmentId,
        segmentNumber: typeof rec.segmentNumber === 'number' ? rec.segmentNumber : segments.length + 1,
        label: typeof rec.label === 'string' && rec.label.length > 0 ? rec.label : rec.segmentId,
        voxelCount: typeof rec.voxelCount === 'number' ? rec.voxelCount : 0,
        volumeMm3: typeof rec.volumeMm3 === 'number' ? rec.volumeMm3 : 0,
        volumeMl: typeof rec.volumeMl === 'number' ? rec.volumeMl : 0,
      })
    }
    const totals = asRecord(data.totals)
    return {
      draft: {
        draftId: typeof draftRec.draftId === 'string' ? draftRec.draftId : draftId,
        artifactId: typeof draftRec.artifactId === 'string' ? draftRec.artifactId : head.id,
        base,
        baseApproved: extractArtifactRefFromUnknown(draftRec.baseApproved),
        head,
        status,
        updatedAt: typeof draftRec.updatedAt === 'string' ? draftRec.updatedAt : undefined,
      },
      segments,
      editCount: typeof totals?.editCount === 'number' ? totals.editCount : 0,
    }
  }

  async applyStroke(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly operation: 'paint' | 'erase'
    readonly plane: 'axial' | 'coronal' | 'sagittal'
    readonly sliceIndex: number
    readonly pointsLPS: ReadonlyArray<readonly [number, number, number]>
    readonly radiusMm: number
  }): Promise<{ readonly head: ArtifactRef; readonly changed: boolean; readonly addedVoxels: number; readonly removedVoxels: number }> {
    const data = await this.runOpAndWait('annotation.applyStroke', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-stroke-${options.draftId}-${options.expectedHead.revision}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        operation: options.operation,
        plane: options.plane,
        sliceIndex: options.sliceIndex,
        pointsLPS: options.pointsLPS.map(p => [p[0], p[1], p[2]]),
        radiusMm: options.radiusMm,
        unit: 'mm',
      },
    })
    return {
      head: extractArtifactRefFromUnknown(data.head) ?? options.expectedHead,
      changed: Boolean(data.changed),
      addedVoxels: typeof data.addedVoxels === 'number' ? data.addedVoxels : 0,
      removedVoxels: typeof data.removedVoxels === 'number' ? data.removedVoxels : 0,
    }
  }

  async applyContour(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly action: 'fill' | 'erase' | 'scissors-keep-inside' | 'scissors-cut-inside'
    readonly plane: 'axial' | 'coronal' | 'sagittal'
    readonly sliceIndex: number
    readonly polygonLPS: ReadonlyArray<readonly [number, number, number]>
    readonly normalLPS: readonly [number, number, number]
  }): Promise<{ readonly head: ArtifactRef; readonly changed: boolean }> {
    const data = await this.runOpAndWait('annotation.applyContour', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-contour-${options.draftId}-${options.expectedHead.revision}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        action: options.action,
        plane: options.plane,
        sliceIndex: options.sliceIndex,
        polygonLPS: options.polygonLPS.map(p => [p[0], p[1], p[2]]),
        normalLPS: [options.normalLPS[0], options.normalLPS[1], options.normalLPS[2]],
      },
    })
    return {
      head: extractArtifactRefFromUnknown(data.head) ?? options.expectedHead,
      changed: Boolean(data.changed),
    }
  }

  async undoDraft(projectId: string, draftId: string, expectedHead: ArtifactRef): Promise<{
    readonly head: ArtifactRef
    readonly changed: boolean
    readonly undoDepthRemaining: number
    readonly redoDepthAvailable: number
  }> {
    const data = await this.runOpAndWait('draft.undo', {
      projectId,
      idempotencyKey: `clinmesh-undo-${draftId}-${expectedHead.revision}-${Date.now()}`,
      input: { draftId, expectedHead },
    })
    return {
      head: extractArtifactRefFromUnknown(data.head) ?? expectedHead,
      changed: Boolean(data.changed),
      undoDepthRemaining: typeof data.undoDepthRemaining === 'number' ? data.undoDepthRemaining : 0,
      redoDepthAvailable: typeof data.redoDepthAvailable === 'number' ? data.redoDepthAvailable : 0,
    }
  }

  async redoDraft(projectId: string, draftId: string, expectedHead: ArtifactRef): Promise<{
    readonly head: ArtifactRef
    readonly changed: boolean
    readonly undoDepthRemaining: number
    readonly redoDepthAvailable: number
  }> {
    const data = await this.runOpAndWait('draft.redo', {
      projectId,
      idempotencyKey: `clinmesh-redo-${draftId}-${expectedHead.revision}-${Date.now()}`,
      input: { draftId, expectedHead },
    })
    return {
      head: extractArtifactRefFromUnknown(data.head) ?? expectedHead,
      changed: Boolean(data.changed),
      undoDepthRemaining: typeof data.undoDepthRemaining === 'number' ? data.undoDepthRemaining : 0,
      redoDepthAvailable: typeof data.redoDepthAvailable === 'number' ? data.redoDepthAvailable : 0,
    }
  }

  async compactDraftCheckpoint(projectId: string, draftId: string, expectedHead: ArtifactRef): Promise<ArtifactRef> {
    const data = await this.runOpAndWait('checkpoint.compact', {
      projectId,
      idempotencyKey: `clinmesh-compact-${draftId}-${expectedHead.revision}-${Date.now()}`,
      input: { draftId, expectedHead },
    })
    return extractArtifactRefFromUnknown(data.head) ?? expectedHead
  }

  async updateSegmentSemantics(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly label: string
  }): Promise<ArtifactRef> {
    const data = await this.runOpAndWait('segmentation.updateSegmentSemantics', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-seg-rename-${options.draftId}-${options.segmentId}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        label: options.label,
      },
    })
    return extractArtifactRefFromUnknown(data.head) ?? options.expectedHead
  }

  async reconstructSurface(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly segmentId: string
    readonly smoothingIterations?: number | undefined
    readonly decimationTargetReduction?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreReconstructSurfaceResult> {
    const data = await this.runOpAndWait('spatial.reconstruct', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-reconstruct-${options.segmentation.id}-${options.segmentation.revision}-${options.segmentId}-${options.smoothingIterations ?? 0}`,
      input: {
        segmentation: options.segmentation,
        segmentId: options.segmentId,
        meshRole: 'formal',
        smoothingIterations: options.smoothingIterations ?? 0,
        decimationTargetReduction: options.decimationTargetReduction ?? 0,
        includeVtp: true,
        includeBrowserBinary: true,
      },
      signal: options.signal,
      onProgress: options.onJobProgress,
    })
    const rawBounds = Array.isArray(data.boundsLPS) && data.boundsLPS.length === 6 && data.boundsLPS.every(n => typeof n === 'number')
      ? data.boundsLPS as [number, number, number, number, number, number]
      : null
    const binRef = asRecord(data.binaryGeometryAssetRef)
    const vtpRef = asRecord(data.vtpAssetRef)
    return {
      mesh: extractArtifactRefFromUnknown(data.mesh) ?? { id: `mesh-${options.segmentId}`, revision: 1 },
      segmentId: typeof data.segmentId === 'string' ? data.segmentId : options.segmentId,
      label: typeof data.label === 'string' ? data.label : options.segmentId,
      isEmpty: Boolean(data.isEmpty),
      cacheHit: Boolean(data.cacheHit),
      vertexCount: typeof data.vertexCount === 'number' ? data.vertexCount : 0,
      triangleCount: typeof data.triangleCount === 'number' ? data.triangleCount : 0,
      surfaceAreaMm2: typeof data.surfaceAreaMm2 === 'number' ? data.surfaceAreaMm2 : 0,
      meshEnclosedVolumeMm3: typeof data.meshEnclosedVolumeMm3 === 'number' ? data.meshEnclosedVolumeMm3 : 0,
      sourceMaskVolumeMm3: typeof data.sourceMaskVolumeMm3 === 'number' ? data.sourceMaskVolumeMm3 : 0,
      sourceMaskVolumeMl: typeof data.sourceMaskVolumeMl === 'number' ? data.sourceMaskVolumeMl : 0,
      boundsLPS: rawBounds,
      binaryGeometryAssetId: typeof binRef?.assetId === 'string' ? binRef.assetId : null,
      vtpAssetId: typeof vtpRef?.assetId === 'string' ? vtpRef.assetId : null,
    }
  }

  async inspectMesh(
    projectId: string,
    meshRef: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CoreInspectedMesh | null> {
    const detail = await this.getArtifactRevision(meshRef.id, meshRef.revision, projectId, signal)
    const data = detail.revision.payload
    const segmentId = typeof data.segmentId === 'string' && data.segmentId.length > 0 ? data.segmentId : null
    if (!segmentId) return null
    const rawBounds = Array.isArray(data.boundsLPS) && data.boundsLPS.length === 6 && data.boundsLPS.every(n => typeof n === 'number')
      ? data.boundsLPS as [number, number, number, number, number, number]
      : null
    const binRef = asRecord(data.binaryGeometryAssetRef)
    const vtpRef = asRecord(data.vtpAssetRef)
    const bindingBin = detail.revision.assetBindings.find(
      b => b.role === 'browser-binary' || b.role === 'surface-binary' || b.role === 'msbg',
    )?.asset.assetId
    const bindingVtp = detail.revision.assetBindings.find(
      b => b.role === 'vtp' || b.role === 'surface-vtp',
    )?.asset.assetId
    return {
      mesh: meshRef,
      sourceSegmentation: extractArtifactRefFromUnknown(data.sourceSegmentation),
      segmentId,
      label: typeof data.label === 'string' && data.label.length > 0 ? data.label : segmentId,
      isEmpty: Boolean(data.isEmpty),
      cacheHit: true,
      vertexCount: typeof data.vertexCount === 'number' ? data.vertexCount : 0,
      triangleCount: typeof data.triangleCount === 'number' ? data.triangleCount : 0,
      surfaceAreaMm2: typeof data.surfaceAreaMm2 === 'number' ? data.surfaceAreaMm2 : 0,
      meshEnclosedVolumeMm3: typeof data.meshEnclosedVolumeMm3 === 'number' ? data.meshEnclosedVolumeMm3 : 0,
      sourceMaskVolumeMm3: typeof data.sourceMaskVolumeMm3 === 'number' ? data.sourceMaskVolumeMm3 : 0,
      sourceMaskVolumeMl: typeof data.sourceMaskVolumeMl === 'number' ? data.sourceMaskVolumeMl : 0,
      boundsLPS: rawBounds,
      binaryGeometryAssetId: typeof binRef?.assetId === 'string' ? binRef.assetId : (bindingBin ?? null),
      vtpAssetId: typeof vtpRef?.assetId === 'string' ? vtpRef.assetId : (bindingVtp ?? null),
    }
  }

  async computeSpatialVolume(
    projectId: string,
    segmentation: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CoreSpatialVolumeResult> {
    const data = await this.runOpAndWait('spatial.volume', {
      projectId,
      idempotencyKey: `clinmesh-volume-${segmentation.id}-${segmentation.revision}`,
      input: { segmentation },
      signal,
    })
    const rawSegs = Array.isArray(data.segments) ? data.segments : []
    const segments: Array<{
      readonly segmentId: string
      readonly label: string
      readonly voxelCount: number
      readonly volumeMm3: number
      readonly volumeMl: number
      readonly voxelVolumeMm3: number
    }> = []
    for (const entry of rawSegs) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.segmentId !== 'string') continue
      segments.push({
        segmentId: rec.segmentId,
        label: typeof rec.label === 'string' ? rec.label : rec.segmentId,
        voxelCount: typeof rec.voxelCount === 'number' ? rec.voxelCount : 0,
        volumeMm3: typeof rec.volumeMm3 === 'number' ? rec.volumeMm3 : 0,
        volumeMl: typeof rec.volumeMl === 'number' ? rec.volumeMl : 0,
        voxelVolumeMm3: typeof rec.voxelVolumeMm3 === 'number' ? rec.voxelVolumeMm3 : 0,
      })
    }
    return {
      measurement: extractArtifactRefFromUnknown(data.measurement),
      segments,
    }
  }

  async listAiModels(signal?: AbortSignal): Promise<CoreAiModelsState> {
    const env = await this.execOp('ai.listModels', {
      input: { includeDisabled: true },
      signal,
    })
    return parseAiModelsState(asRecord(env.data) ?? {})
  }

  async configureAiModels(patch: {
    readonly defaultModelId?: string | undefined
    readonly backend?: 'totalsegmentator' | 'heuristic-smoke' | 'http' | 'external-cli' | 'interactive-prompt' | undefined
    readonly device?: 'auto' | 'gpu' | 'cpu' | undefined
    readonly autoReconstruct3d?: boolean | undefined
    readonly modelEndpoint?: string | null | undefined
  }): Promise<CoreAiModelsState> {
    const trimmedEndpoint = typeof patch.modelEndpoint === 'string' ? patch.modelEndpoint.trim() : undefined
    const env = await this.execOp('ai.configureModels', {
      idempotencyKey: `clinmesh-ai-cfg-${Date.now()}`,
      input: {
        ...(patch.defaultModelId ? { defaultModelId: patch.defaultModelId } : {}),
        ...(patch.backend ? { backend: patch.backend } : {}),
        ...(patch.device ? { device: patch.device } : {}),
        ...(patch.autoReconstruct3d !== undefined ? { autoReconstruct3d: patch.autoReconstruct3d } : {}),
        ...(trimmedEndpoint !== undefined && trimmedEndpoint.length > 0 ? { modelEndpoint: trimmedEndpoint } : {}),
      },
    })
    return parseAiModelsState(asRecord(env.data) ?? {})
  }

  async prepareAiWeights(options: {
    readonly modelId: string
    readonly projectId?: string | undefined
    readonly verifyOnly?: boolean | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreAiPrepareWeightsResult> {
    const verifyOnly = options.verifyOnly === true
    const data = await this.runOpAndWait('ai.prepareWeights', {
      ...(options.projectId ? { projectId: options.projectId } : {}),
      idempotencyKey: `clinmesh-ai-weights-${options.modelId}-${verifyOnly ? 'verify' : 'download'}-${Date.now()}`,
      input: {
        modelId: options.modelId,
        verifyOnly,
      },
      signal: options.signal,
      timeoutMs: 600_000,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const rawDatasets = Array.isArray(data.datasets) ? data.datasets : []
    const datasets: Array<{ readonly datasetId: string; readonly ready: boolean; readonly sha256: string | null }> = []
    for (const entry of rawDatasets) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.datasetId !== 'string') continue
      datasets.push({
        datasetId: rec.datasetId,
        ready: Boolean(rec.ready),
        sha256: typeof rec.sha256 === 'string' && rec.sha256.length > 0 ? rec.sha256 : null,
      })
    }
    return {
      modelId: typeof data.modelId === 'string' ? data.modelId : options.modelId,
      displayName: typeof data.displayName === 'string' ? data.displayName : options.modelId,
      ready: Boolean(data.ready),
      verifiedAt: typeof data.verifiedAt === 'string' ? data.verifiedAt : null,
      weightsSha256: typeof data.weightsSha256 === 'string' && data.weightsSha256.length > 0 ? data.weightsSha256 : null,
      datasets,
    }
  }

  async runAiSegmentation(options: {
    readonly projectId: string
    readonly volume: ArtifactRef
    readonly modelId: string
    readonly backend?: string | undefined
    readonly device?: 'auto' | 'gpu' | 'cpu' | undefined
    readonly autoReconstruct3d?: boolean | undefined
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreAiRunSegmentationResult> {
    const data = await this.runOpAndWait('ai.runSegmentation', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-ai-seg-${options.volume.id}-${options.modelId}-${Date.now()}`,
      input: {
        volume: options.volume,
        modelId: options.modelId,
        ...(options.backend ? { backend: options.backend } : {}),
        ...(options.device ? { device: options.device } : {}),
        fallbackToCpu: true,
        resultMode: 'derived-segmentation-set',
        autoReconstruct3d: options.autoReconstruct3d === true,
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      timeoutMs: 300_000,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    return {
      segmentation: extractArtifactRefFromUnknown(data.segmentation),
      modelId: typeof data.modelId === 'string' ? data.modelId : options.modelId,
      displayName: typeof data.displayName === 'string' ? data.displayName : options.modelId,
      deviceUsed: typeof data.deviceUsed === 'string' ? data.deviceUsed : 'cpu',
      segmentCount: typeof data.segmentCount === 'number' ? data.segmentCount : 0,
      nonEmptySegmentCount: typeof data.nonEmptySegmentCount === 'number' ? data.nonEmptySegmentCount : 0,
      durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
    }
  }

  async listComments(
    projectId: string,
    volumeId?: string,
    signal?: AbortSignal,
  ): Promise<CoreSpatialCommentItem[]> {
    const env = await this.execOp('comment.list', {
      projectId,
      input: volumeId ? { volumeId } : {},
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawItems = Array.isArray(data.items) ? data.items : []
    const out: CoreSpatialCommentItem[] = []
    for (const entry of rawItems) {
      const rec = asRecord(entry)
      const c = asRecord(rec?.comment) ?? rec
      if (!c || typeof c.commentId !== 'string') continue
      const anchor = asRecord(c.anchor)
      const rawPt = Array.isArray(anchor?.pointLPS) ? anchor.pointLPS : (Array.isArray(anchor?.planeOriginLPS) ? anchor.planeOriginLPS : null)
      const pointLPS: readonly [number, number, number] = rawPt && rawPt.length === 3 && rawPt.every((n): n is number => typeof n === 'number')
        ? [rawPt[0]!, rawPt[1]!, rawPt[2]!]
        : [0, 0, 0]
      out.push({
        commentId: c.commentId,
        message: typeof c.message === 'string' ? c.message : '',
        status: c.status === 'resolved' ? 'resolved' : 'open',
        authorId: typeof c.authorId === 'string' ? c.authorId : 'researcher',
        createdAt: typeof c.createdAt === 'string' ? c.createdAt : '',
        pointLPS,
        segmentId: typeof c.segmentId === 'string' ? c.segmentId : undefined,
      })
    }
    return out
  }

  async createComment(options: {
    readonly projectId: string
    readonly volume: ArtifactRef
    readonly target?: ArtifactRef | null | undefined
    readonly segmentId?: string | null | undefined
    readonly frameId: string
    readonly pointLPS: readonly [number, number, number]
    readonly message: string
  }): Promise<CoreSpatialCommentItem> {
    const env = await this.execOp('comment.create', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-comment-${options.volume.id}-${Date.now()}`,
      input: {
        volume: options.volume,
        ...(options.target ? { target: options.target } : {}),
        ...(options.segmentId ? { segmentId: options.segmentId } : {}),
        frameId: options.frameId,
        anchor: {
          kind: 'point',
          pointLPS: [options.pointLPS[0], options.pointLPS[1], options.pointLPS[2]],
        },
        message: options.message,
      },
    })
    const data = asRecord(env.data) ?? {}
    const c = asRecord(data.comment) ?? data
    return {
      commentId: typeof c.commentId === 'string' ? c.commentId : `cmt-${Date.now()}`,
      message: typeof c.message === 'string' ? c.message : options.message,
      status: c.status === 'resolved' ? 'resolved' : 'open',
      authorId: typeof c.authorId === 'string' ? c.authorId : 'researcher',
      createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
      pointLPS: options.pointLPS,
      segmentId: options.segmentId ?? undefined,
    }
  }

  async resolveComment(
    projectId: string,
    commentId: string,
    status: 'resolved' | 'open',
    resolutionNote?: string,
  ): Promise<void> {
    await this.execOp('comment.resolve', {
      projectId,
      idempotencyKey: `clinmesh-cmt-resolve-${commentId}-${status}-${Date.now()}`,
      input: {
        commentId,
        status,
        ...(resolutionNote?.trim() ? { resolutionNote: resolutionNote.trim() } : {}),
      },
    })
  }

  async inspectComment(
    projectId: string,
    commentId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly replies: CoreSpatialCommentReply[] }> {
    const env = await this.execOp('comment.inspect', {
      projectId,
      input: { commentId, includeReplies: true, includeGrants: false },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawReplies = Array.isArray(data.replies) ? data.replies : []
    const replies: CoreSpatialCommentReply[] = []
    for (const entry of rawReplies) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.message !== 'string') continue
      replies.push({
        replyId: typeof rec.replyId === 'string' ? rec.replyId : `reply-${replies.length + 1}`,
        message: rec.message,
        authorId: typeof rec.authorId === 'string' ? rec.authorId : 'researcher',
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
      })
    }
    return { replies }
  }

  async replyToComment(
    projectId: string,
    commentId: string,
    message: string,
  ): Promise<CoreSpatialCommentReply> {
    const env = await this.execOp('comment.reply', {
      projectId,
      idempotencyKey: `clinmesh-cmt-reply-${commentId}-${Date.now()}`,
      input: { commentId, message },
    })
    const data = asRecord(env.data) ?? {}
    const rec = asRecord(data.reply) ?? data
    return {
      replyId: typeof rec.replyId === 'string' ? rec.replyId : `reply-${Date.now()}`,
      message: typeof rec.message === 'string' ? rec.message : message,
      authorId: typeof rec.authorId === 'string' ? rec.authorId : 'researcher',
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
    }
  }

  async diffSegmentationRevisions(
    projectId: string,
    from: ArtifactRef,
    to: ArtifactRef,
    segmentIds?: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly unchanged: boolean; readonly segments: CoreHistoryDiffSegment[] }> {
    const env = await this.execOp('history.diff', {
      projectId,
      input: {
        from,
        to,
        ...(segmentIds && segmentIds.length > 0 ? { segmentIds: [...segmentIds] } : {}),
      },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawSegments = Array.isArray(data.segments) ? data.segments : []
    const segments: CoreHistoryDiffSegment[] = []
    for (const entry of rawSegments) {
      const rec = asRecord(entry)
      if (!rec || typeof rec.segmentId !== 'string') continue
      segments.push({
        segmentId: rec.segmentId,
        label: typeof rec.label === 'string' ? rec.label : rec.segmentId,
        unchanged: Boolean(rec.unchanged),
        addedVoxels: typeof rec.addedVoxels === 'number' ? rec.addedVoxels : 0,
        removedVoxels: typeof rec.removedVoxels === 'number' ? rec.removedVoxels : 0,
      })
    }
    return {
      unchanged: Boolean(data.unchanged),
      segments,
    }
  }

  async restoreSegmentationRevision(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly restoreFrom: ArtifactRef
  }): Promise<{ readonly head: ArtifactRef; readonly changed: boolean }> {
    const data = await this.runOpAndWait('history.restore', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-restore-${options.draftId}-${options.expectedHead.revision}-${options.restoreFrom.revision}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        restoreFrom: options.restoreFrom,
      },
    })
    return {
      head: extractArtifactRefFromUnknown(data.head) ?? options.expectedHead,
      changed: Boolean(data.changed),
    }
  }

  async exportVolumeNifti(options: {
    readonly projectId: string
    readonly volume: ArtifactRef
    readonly compression?: 'gzip' | 'none' | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly blob: Blob; readonly fileName: string }> {
    const compression = options.compression ?? 'gzip'
    const data = await this.runOpAndWait('export.volumeNifti', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-exp-vol-${options.volume.id}-${options.volume.revision}-${compression}-${Date.now()}`,
      input: { volume: options.volume, compression },
      signal: options.signal,
    })
    const niftiAsset = asRecord(data.niftiAsset)
    const files = Array.isArray(data.files) ? data.files : []
    const volEntry = files.map(asRecord).find(f => f?.role === 'nifti-volume') ?? asRecord(files[0])
    const assetId = typeof niftiAsset?.assetId === 'string'
      ? niftiAsset.assetId
      : (typeof asRecord(volEntry?.asset)?.assetId === 'string' ? asRecord(volEntry?.asset)!.assetId as string : null)
    if (!assetId) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '导出 NIfTI 体数据未返回文件资产。', 500)
    }
    const manifestRec = asRecord(data.manifest)
    const niftiFileRec = asRecord(manifestRec?.niftiFile)
    const fileName = (typeof volEntry?.fileName === 'string' && volEntry.fileName.length > 0 ? volEntry.fileName : null)
      ?? (typeof niftiFileRec?.fileName === 'string' && niftiFileRec.fileName.length > 0 ? niftiFileRec.fileName : null)
      ?? `${options.volume.id}_v${options.volume.revision}.${compression === 'gzip' ? 'nii.gz' : 'nii'}`
    const downloaded = await this.readAsset(assetId, { projectId: options.projectId, signal: options.signal })
    return {
      blob: new Blob([new Uint8Array(downloaded.bytes)], {
        type: compression === 'gzip' ? 'application/gzip' : 'application/octet-stream',
      }),
      fileName,
    }
  }

  async exportSegmentationNifti(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly segmentIds?: readonly string[] | undefined
    readonly compression?: 'gzip' | 'none' | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<ReadonlyArray<{ readonly blob: Blob; readonly fileName: string; readonly segmentId?: string | undefined }>> {
    const compression = options.compression ?? 'gzip'
    const data = await this.runOpAndWait('export.nifti', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-exp-seg-nii-${options.segmentation.id}-${options.segmentation.revision}-${Date.now()}`,
      input: {
        segmentation: options.segmentation,
        ...(options.segmentIds && options.segmentIds.length > 0 ? { segmentIds: [...options.segmentIds] } : {}),
        compression,
      },
      signal: options.signal,
    })
    const rawFiles = Array.isArray(data.files) ? data.files : []
    const maskEntries = rawFiles
      .map(asRecord)
      .filter((f): f is Record<string, unknown> => f !== null && f.role === 'nifti-segment-mask')
    if (maskEntries.length === 0) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '导出 NIfTI 分割掩膜未返回文件资产。', 500)
    }
    const results: Array<{ readonly blob: Blob; readonly fileName: string; readonly segmentId?: string | undefined }> = []
    for (const entry of maskEntries) {
      const assetId = typeof asRecord(entry.asset)?.assetId === 'string' ? asRecord(entry.asset)!.assetId as string : null
      if (!assetId) continue
      const fileName = typeof entry.fileName === 'string' && entry.fileName.length > 0
        ? entry.fileName
        : `${options.segmentation.id}_${typeof entry.segmentId === 'string' ? entry.segmentId : 'mask'}.${compression === 'gzip' ? 'nii.gz' : 'nii'}`
      const downloaded = await this.readAsset(assetId, { projectId: options.projectId, signal: options.signal })
      results.push({
        blob: new Blob([new Uint8Array(downloaded.bytes)], {
          type: compression === 'gzip' ? 'application/gzip' : 'application/octet-stream',
        }),
        fileName,
        segmentId: typeof entry.segmentId === 'string' ? entry.segmentId : undefined,
      })
    }
    if (results.length === 0) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '导出 NIfTI 分割掩膜资产读取失败。', 500)
    }
    return results
  }

  async exportSegmentationDicomSeg(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly segmentIds?: readonly string[] | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly blob: Blob; readonly fileName: string }> {
    const data = await this.runOpAndWait('export.seg', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-exp-seg-dcm-${options.segmentation.id}-${options.segmentation.revision}-${Date.now()}`,
      input: {
        segmentation: options.segmentation,
        ...(options.segmentIds && options.segmentIds.length > 0 ? { segmentIds: [...options.segmentIds] } : {}),
        omitEmptyFrames: true,
      },
      signal: options.signal,
    })
    const dicomAsset = asRecord(data.dicomAsset)
    const files = Array.isArray(data.files) ? data.files : []
    const segEntry = files.map(asRecord).find(f => f?.role === 'dicom-binary-seg') ?? asRecord(files[0])
    const assetId = typeof dicomAsset?.assetId === 'string'
      ? dicomAsset.assetId
      : (typeof asRecord(segEntry?.asset)?.assetId === 'string' ? asRecord(segEntry?.asset)!.assetId as string : null)
    if (!assetId) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '导出 DICOM SEG 未返回文件资产。', 500)
    }
    const fileName = typeof segEntry?.fileName === 'string' && segEntry.fileName.length > 0
      ? segEntry.fileName
      : `${options.segmentation.id}_v${options.segmentation.revision}.seg.dcm`
    const downloaded = await this.readAsset(assetId, { projectId: options.projectId, signal: options.signal })
    return {
      blob: new Blob([new Uint8Array(downloaded.bytes)], { type: 'application/dicom' }),
      fileName,
    }
  }

  async exportFormalMesh(options: {
    readonly projectId: string
    readonly mesh: ArtifactRef
    readonly fallbackName?: string | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly blob: Blob; readonly fileName: string }> {
    const data = await this.runOpAndWait('export.mesh', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-exp-mesh-${options.mesh.id}-${options.mesh.revision}-${Date.now()}`,
      input: { mesh: options.mesh },
      signal: options.signal,
    })
    const vtpAsset = asRecord(data.vtpAsset)
    const files = Array.isArray(data.files) ? data.files : []
    const meshEntry = files.map(asRecord).find(f => f?.role === 'formal-surface-vtp') ?? asRecord(files[0])
    const assetId = typeof vtpAsset?.assetId === 'string'
      ? vtpAsset.assetId
      : (typeof asRecord(meshEntry?.asset)?.assetId === 'string' ? asRecord(meshEntry?.asset)!.assetId as string : null)
    if (!assetId) {
      throw new MedicalSpatialCoreClientError('EXPORT_FAILED', '导出正式 VTP 网格未返回文件资产。', 500)
    }
    const fileName = typeof meshEntry?.fileName === 'string' && meshEntry.fileName.length > 0
      ? meshEntry.fileName
      : `${options.fallbackName ?? options.mesh.id}.vtp`
    const downloaded = await this.readAsset(assetId, { projectId: options.projectId, signal: options.signal })
    return {
      blob: new Blob([new Uint8Array(downloaded.bytes)], { type: 'application/xml' }),
      fileName,
    }
  }

  async listScenes(
    projectId: string,
    volumeId?: string,
    signal?: AbortSignal,
  ): Promise<CoreSavedSceneItem[]> {
    const env = await this.execOp('scene.list', {
      projectId,
      input: volumeId ? { volumeId, limit: 50 } : { limit: 50 },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawItems = Array.isArray(data.items) ? data.items : []
    const scenes: CoreSavedSceneItem[] = []
    for (const item of rawItems) {
      const parsed = this.#parseSavedSceneRecord(asRecord(item))
      if (parsed) scenes.push(parsed)
    }
    return scenes
  }

  async saveScene(options: {
    readonly projectId: string
    readonly name: string
    readonly description?: string | undefined
    readonly volumeRef: ArtifactRef
    readonly segmentationRef?: ArtifactRef | null | undefined
    readonly draftId?: string | null | undefined
    readonly viewport: CoreSavedSceneViewport
  }): Promise<CoreSavedSceneItem> {
    const env = await this.execOp('scene.save', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-scene-save-${options.volumeRef.id}-${Date.now()}`,
      input: {
        name: options.name,
        ...(options.description?.trim() ? { description: options.description.trim() } : {}),
        volumeRef: options.volumeRef,
        segmentationRef: options.segmentationRef ?? null,
        draftId: options.draftId ?? null,
        viewport: {
          layout: options.viewport.layout,
          show3DPanel: options.viewport.show3DPanel,
          activePlane: options.viewport.activePlane,
          crosshairVoxel: [
            Math.max(0, Math.round(options.viewport.crosshairVoxel[0])),
            Math.max(0, Math.round(options.viewport.crosshairVoxel[1])),
            Math.max(0, Math.round(options.viewport.crosshairVoxel[2])),
          ],
          zoom: options.viewport.zoom,
          pan: [options.viewport.pan[0], options.viewport.pan[1]],
          windowWidth: Math.max(1, options.viewport.windowWidth),
          windowLevel: options.viewport.windowLevel,
          showOverlay: options.viewport.showOverlay,
          selectedSegmentId: options.viewport.selectedSegmentId,
          segmentAppearance: options.viewport.segmentAppearance.map(s => ({
            segmentId: s.segmentId,
            visible: s.visible,
            opacity: s.opacity,
          })),
        },
      },
    })
    const parsed = this.#parseSavedSceneRecord(asRecord(env.data))
    if (parsed) return parsed
    return {
      scene: extractArtifactRefFromUnknown(asRecord(env.data)?.scene) ?? { id: `scene-${Date.now()}`, revision: 1 },
      name: options.name,
      description: options.description ?? null,
      volumeRef: options.volumeRef,
      segmentationRef: options.segmentationRef ?? null,
      viewport: options.viewport,
      savedAt: new Date().toISOString(),
    }
  }

  async inspectScene(
    projectId: string,
    scene: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CoreSavedSceneItem | null> {
    const env = await this.execOp('scene.inspect', {
      projectId,
      input: { scene },
      signal,
    })
    return this.#parseSavedSceneRecord(asRecord(env.data))
  }

  #parseSavedSceneRecord(rec: Record<string, unknown> | null): CoreSavedSceneItem | null {
    if (!rec) return null
    const scene = extractArtifactRefFromUnknown(rec.scene)
    const volumeRef = extractArtifactRefFromUnknown(rec.volumeRef)
    const vp = asRecord(rec.viewport)
    if (!scene || !volumeRef || !vp) return null
    const rawCross = Array.isArray(vp.crosshairVoxel) && vp.crosshairVoxel.length === 3
      && vp.crosshairVoxel.every((n): n is number => typeof n === 'number')
      ? [vp.crosshairVoxel[0]!, vp.crosshairVoxel[1]!, vp.crosshairVoxel[2]!] as const
      : [0, 0, 0] as const
    const rawPan = Array.isArray(vp.pan) && vp.pan.length === 2
      && vp.pan.every((n): n is number => typeof n === 'number')
      ? [vp.pan[0]!, vp.pan[1]!] as const
      : [0, 0] as const
    const rawAppearance = Array.isArray(vp.segmentAppearance) ? vp.segmentAppearance : []
    const segmentAppearance = rawAppearance
      .map(asRecord)
      .filter((a): a is Record<string, unknown> => a !== null && typeof a.segmentId === 'string')
      .map(a => ({
        segmentId: a.segmentId as string,
        visible: a.visible !== false,
        opacity: typeof a.opacity === 'number' ? a.opacity : 1,
      }))
    return {
      scene,
      name: typeof rec.name === 'string' && rec.name.length > 0 ? rec.name : scene.id,
      description: typeof rec.description === 'string' ? rec.description : null,
      volumeRef,
      segmentationRef: extractArtifactRefFromUnknown(rec.segmentationRef),
      viewport: {
        layout: vp.layout === 'refine' ? 'refine' : 'mpr',
        show3DPanel: vp.show3DPanel !== false,
        activePlane: vp.activePlane === 'coronal' || vp.activePlane === 'sagittal' ? vp.activePlane : 'axial',
        crosshairVoxel: rawCross,
        zoom: typeof vp.zoom === 'number' && vp.zoom > 0 ? vp.zoom : 1,
        pan: rawPan,
        windowWidth: typeof vp.windowWidth === 'number' && vp.windowWidth > 0 ? vp.windowWidth : 1500,
        windowLevel: typeof vp.windowLevel === 'number' ? vp.windowLevel : -600,
        showOverlay: vp.showOverlay !== false,
        selectedSegmentId: typeof vp.selectedSegmentId === 'string' ? vp.selectedSegmentId : null,
        segmentAppearance,
      },
      savedAt: typeof rec.savedAt === 'string' ? rec.savedAt : '',
    }
  }

  /**
   * Subscribes to Core's SSE event stream (`GET /v1/events`) via same-origin proxy
   * with `Last-Event-ID` resumption and bounded reconnect backoff before signaling
   * graceful polling fallback.
   */
  async subscribeWorkspaceEvents(options: {
    readonly projectId?: string | undefined
    readonly afterSeq?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly maxReconnectAttempts?: number | undefined
    readonly retryDelayMs?: number | undefined
    readonly onEvent: (event: CoreWorkspaceEvent) => void
    readonly onConnectionChange?: ((state: 'connected' | 'reconnecting' | 'fallback') => void) | undefined
  }): Promise<void> {
    const maxAttempts = Math.max(0, options.maxReconnectAttempts ?? 3)
    const baseDelayMs = Math.max(20, options.retryDelayMs ?? 1_000)
    let lastSeq: number | null = typeof options.afterSeq === 'number' && Number.isInteger(options.afterSeq) && options.afterSeq >= 0
      ? options.afterSeq
      : null
    let consecutiveFailures = 0

    const sleepAbortable = (ms: number): Promise<void> => new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve()
        return
      }
      const timer = globalThis.setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        globalThis.clearTimeout(timer)
        resolve()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })

    while (!options.signal?.aborted) {
      const query = new URLSearchParams({ workspaceId: this.workspaceId })
      if (options.projectId) query.set('projectId', options.projectId)
      if (lastSeq !== null) query.set('afterSeq', String(lastSeq))
      const headers = this.#buildHeaders({
        Accept: 'text/event-stream',
        ...(lastSeq !== null ? { 'Last-Event-ID': String(lastSeq) } : {}),
      })
      try {
        const response = await fetch(`${this.basePath}/v1/events?${query.toString()}`, {
          method: 'GET',
          credentials: 'include',
          headers,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
        if (!response.ok || !response.body || !contentType.includes('text/event-stream')) {
          throw new MedicalSpatialCoreClientError('SSE_UNAVAILABLE', `SSE 事件流连接失败（HTTP ${response.status}）`, response.status, response.status >= 500)
        }
        consecutiveFailures = 0
        this.#sseConnected = true
        options.onConnectionChange?.('connected')
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SseStreamParser()
        try {
          while (!options.signal?.aborted) {
            const { value, done } = await reader.read()
            if (done) break
            const text = decoder.decode(value, { stream: true })
            const frames = parser.feed(text)
            for (const evt of frames) {
              if (evt.id !== null) lastSeq = evt.id
              if (evt.jobId) this.#notifyJobWakeup(evt.jobId)
              options.onEvent(evt)
            }
          }
          const trailing = decoder.decode()
          if (trailing.length > 0) {
            for (const evt of parser.feed(`${trailing}\n\n`)) {
              if (evt.id !== null) lastSeq = evt.id
              if (evt.jobId) this.#notifyJobWakeup(evt.jobId)
              options.onEvent(evt)
            }
          }
        } finally {
          this.#sseConnected = false
          reader.releaseLock()
        }
        if (options.signal?.aborted) return
      } catch {
        this.#sseConnected = false
        if (options.signal?.aborted) return
      }
      consecutiveFailures += 1
      if (consecutiveFailures > maxAttempts) {
        options.onConnectionChange?.('fallback')
        return
      }
      options.onConnectionChange?.('reconnecting')
      await sleepAbortable(Math.min(8_000, baseDelayMs * (2 ** (consecutiveFailures - 1))))
    }
  }

  async submitDraftForReview(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedCandidate: ArtifactRef
    readonly note?: string | undefined
  }): Promise<CoreReviewRequestItem> {
    const validated = await this.execOp('review.validateCandidate', {
      projectId: options.projectId,
      input: {
        candidate: options.expectedCandidate,
        draftId: options.draftId,
      },
    })
    const vData = asRecord(validated.data) ?? {}
    if (vData.passed === false) {
      const reportRec = asRecord(vData.report)
      const rawChecks = Array.isArray(reportRec?.checks) ? reportRec.checks : []
      const failedChecks = rawChecks
        .map(item => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null && item.passed === false)
      const hasDigestMismatch = failedChecks.some(check =>
        Array.isArray(asRecord(check.details)?.issues)
        && (asRecord(check.details)!.issues as unknown[]).some(
          issue => asRecord(issue)?.reason === 'OBJECT_DIGEST_METADATA_MISMATCH',
        ),
      )
      if (hasDigestMismatch) {
        throw new MedicalSpatialCoreClientError(
          'VALIDATION_DIGEST_MISMATCH',
          '审核前校验未通过：当前 Core 校验器暂不支持非 ASCII 字符的分割标签名称，请先在左侧将标签重命名为英文/数字（如 Target_Lesion）后再提交审核。',
          422,
        )
      }
      const reasons = failedChecks
        .map(check => (typeof check.message === 'string' ? check.message : null))
        .filter((msg): msg is string => msg !== null)
      throw new MedicalSpatialCoreClientError(
        'VALIDATION_FAILED',
        reasons.length > 0 ? `审核前校验未通过：${reasons.join('；')}` : '候选分割修订未通过一致性校验，暂无法提交审核。',
        422,
      )
    }
    const validationId = typeof vData.validationId === 'string' ? vData.validationId : undefined
    const contentHash = typeof vData.contentHash === 'string' ? vData.contentHash : undefined
    const submitted = await this.execOp('draft.submitReview', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-submit-review-${options.draftId}-${options.expectedCandidate.revision}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedCandidate: options.expectedCandidate,
        ...(validationId ? { validationId } : {}),
        ...(contentHash ? { expectedContentHash: contentHash } : {}),
        ...(options.note?.trim() ? { note: options.note.trim() } : {}),
      },
    })
    const sData = asRecord(submitted.data) ?? {}
    const parsed = parseReviewRecord(asRecord(sData.review) ?? sData)
    if (!parsed) {
      throw new MedicalSpatialCoreClientError('REVIEW_SUBMIT_INVALID', '提交审核成功但返回结构异常。', 502)
    }
    return parsed
  }

  async listReviews(projectId: string, signal?: AbortSignal): Promise<CoreReviewRequestItem[]> {
    const env = await this.execOp('review.list', {
      projectId,
      input: {},
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawItems = Array.isArray(data.items) ? data.items : []
    const out: CoreReviewRequestItem[] = []
    for (const item of rawItems) {
      const parsed = parseReviewRecord(asRecord(item))
      if (parsed) out.push(parsed)
    }
    return out
  }

  async setReviewPolicy(
    projectId: string,
    mode: 'solo-research' | 'dual-reviewer',
  ): Promise<void> {
    await this.execOp('review.setPolicy', {
      projectId,
      idempotencyKey: `clinmesh-review-policy-${mode}-${Date.now()}`,
      input: { mode },
    })
  }

  async approveReview(options: {
    readonly projectId: string
    readonly review: CoreReviewRequestItem
    readonly reason?: string | undefined
    readonly explicitSelfReview?: boolean | undefined
  }): Promise<ArtifactRef> {
    const env = await this.execOp('review.approve', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-review-approve-${options.review.reviewId}-${Date.now()}`,
      input: {
        reviewId: options.review.reviewId,
        expectedCandidate: options.review.candidate,
        expectedBaseApproved: options.review.baseApproved,
        expectedContentHash: options.review.contentHash,
        validationId: options.review.validationId,
        ...(options.explicitSelfReview === true ? { explicitSelfReview: true } : {}),
        ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
      },
    })
    const data = asRecord(env.data) ?? {}
    return extractArtifactRefFromUnknown(data.approvedHead) ?? options.review.candidate
  }

  async rejectReview(options: {
    readonly projectId: string
    readonly review: CoreReviewRequestItem
    readonly reason: string
  }): Promise<void> {
    await this.execOp('review.reject', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-review-reject-${options.review.reviewId}-${Date.now()}`,
      input: {
        reviewId: options.review.reviewId,
        reason: options.reason,
        expectedCandidate: options.review.candidate,
        expectedContentHash: options.review.contentHash,
      },
    })
  }

  async listRuns(projectId: string, signal?: AbortSignal): Promise<CoreResearchRunItem[]> {
    const env = await this.execOp('run.list', {
      projectId,
      input: { limit: 50 },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawItems = Array.isArray(data.items) ? data.items : []
    const out: CoreResearchRunItem[] = []
    for (const item of rawItems) {
      const rec = asRecord(item)
      if (!rec || typeof rec.runId !== 'string') continue
      out.push({
        runId: rec.runId,
        status: typeof rec.status === 'string' ? rec.status : 'unknown',
        title: typeof rec.title === 'string' && rec.title.length > 0 ? rec.title : rec.runId,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined,
      })
    }
    return out
  }

  async replayRunOp(projectId: string, runId: string, signal?: AbortSignal): Promise<CoreRunReplaySnapshot> {
    const env = await this.execOp('run.replay', {
      projectId,
      input: { runId },
      signal,
    })
    const data = asRecord(env.data) ?? {}
    const rawSteps = Array.isArray(data.steps) ? data.steps : []
    const steps: Array<{ readonly stepId: string; readonly operationId: string; readonly status: string }> = []
    for (const entry of rawSteps) {
      const rec = asRecord(entry)
      if (!rec) continue
      steps.push({
        stepId: typeof rec.stepId === 'string' ? rec.stepId : `step-${steps.length + 1}`,
        operationId: typeof rec.operationId === 'string' ? rec.operationId : 'unknown',
        status: typeof rec.status === 'string' ? rec.status : 'succeeded',
      })
    }
    return {
      runId: typeof data.runId === 'string' ? data.runId : runId,
      readOnly: data.readOnly !== false,
      runStatus: typeof data.runStatus === 'string' ? data.runStatus : 'completed',
      engineVersion: typeof data.engineVersion === 'string' ? data.engineVersion : 'core',
      algorithmVersion: typeof data.algorithmVersion === 'string' ? data.algorithmVersion : '1.0.0',
      manifestRef: extractArtifactRefFromUnknown(data.manifestRef),
      steps,
    }
  }

  async runSegmentationMorphology(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly operation: 'dilate' | 'erode' | 'open' | 'close' | 'fillHoles'
    readonly radiusMm?: number | undefined
    readonly fillHolesMode?: '3d' | 'per-slice-axial' | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreMorphologyResult> {
    const raw = await this.runOpAndWait('segmentation.morphology', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-morph-${options.draftId}-${options.expectedHead.revision}-${options.segmentId}-${options.operation}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        operation: options.operation,
        ...(options.operation !== 'fillHoles' ? { radiusMm: options.radiusMm ?? 2 } : {}),
        ...(options.operation === 'fillHoles' ? { fillHolesMode: options.fillHolesMode ?? '3d' } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireMorphologyResultSchema, raw, '形态学运算')
    const head = data.head ?? null
    const seg = data.segmentation ?? head ?? options.expectedHead
    return {
      segmentation: { id: seg.id, revision: seg.revision },
      head: head ? { id: head.id, revision: head.revision } : { id: seg.id, revision: seg.revision },
      changed: Boolean(data.changed),
      addedVoxelCount: data.addedVoxelCount ?? 0,
      removedVoxelCount: data.removedVoxelCount ?? 0,
      voxelCountAfter: data.voxelCountAfter ?? 0,
    }
  }

  async runSegmentationFilterIslands(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly mode: 'keep-largest' | 'keep-top-k' | 'min-volume-mm3'
    readonly topK?: number | undefined
    readonly minVolumeMm3?: number | undefined
    readonly connectivity?: 6 | 18 | 26 | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreFilterIslandsResult> {
    const raw = await this.runOpAndWait('segmentation.filterIslands', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-islands-${options.draftId}-${options.expectedHead.revision}-${options.segmentId}-${options.mode}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        mode: options.mode,
        connectivity: options.connectivity ?? 26,
        ...(options.mode === 'keep-top-k' ? { topK: Math.max(1, Math.round(options.topK ?? 2)) } : {}),
        ...(options.mode === 'min-volume-mm3' ? { minVolumeMm3: Math.max(0.1, options.minVolumeMm3 ?? 100) } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireFilterIslandsResultSchema, raw, '连通岛屿过滤')
    const head = data.head ?? null
    const seg = data.segmentation ?? head ?? options.expectedHead
    return {
      segmentation: { id: seg.id, revision: seg.revision },
      head: head ? { id: head.id, revision: head.revision } : { id: seg.id, revision: seg.revision },
      changed: Boolean(data.changed),
      keptComponentCount: data.keptComponentCount ?? 0,
      removedComponentCount: data.removedComponentCount ?? 0,
      voxelCountAfter: data.voxelCountAfter ?? 0,
    }
  }

  async runSegmentationInterpolate(options: {
    readonly projectId: string
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly axis?: 'z' | 'y' | 'x' | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreInterpolateResult> {
    const raw = await this.runOpAndWait('segmentation.interpolate', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-interp-${options.draftId}-${options.expectedHead.revision}-${options.segmentId}-${Date.now()}`,
      input: {
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        axis: options.axis ?? 'z',
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireInterpolateResultSchema, raw, '层间形态插值')
    const head = data.head ?? null
    const seg = data.segmentation ?? head ?? options.expectedHead
    return {
      segmentation: { id: seg.id, revision: seg.revision },
      head: head ? { id: head.id, revision: head.revision } : { id: seg.id, revision: seg.revision },
      changed: Boolean(data.changed),
      interpolatedSliceCount: data.interpolatedSliceCount ?? 0,
      addedVoxelCount: data.addedVoxelCount ?? 0,
    }
  }

  async runSegmentationRegionGrow(options: {
    readonly projectId: string
    readonly volume: ArtifactRef
    readonly draftId: string
    readonly expectedHead: ArtifactRef
    readonly segmentId: string
    readonly seedsLPS: ReadonlyArray<readonly [number, number, number]>
    readonly method: 'connected-threshold' | 'confidence-connected'
    readonly lowerIntensity?: number | undefined
    readonly upperIntensity?: number | undefined
    readonly multiplier?: number | undefined
    readonly iterations?: number | undefined
    readonly combineMode?: 'union' | 'replace' | undefined
    readonly maxRadiusMm: number
    readonly maxGrowthVoxels: number
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreRegionGrowResult> {
    const raw = await this.runOpAndWait('segmentation.regionGrow', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-rgrow-${options.draftId}-${options.expectedHead.revision}-${options.segmentId}-${Date.now()}`,
      input: {
        volume: options.volume,
        draftId: options.draftId,
        expectedHead: options.expectedHead,
        segmentId: options.segmentId,
        seedsLPS: options.seedsLPS.map(pt => [pt[0], pt[1], pt[2]]),
        method: options.method,
        ...(options.method === 'connected-threshold'
          ? {
              lowerIntensity: options.lowerIntensity ?? -200,
              upperIntensity: options.upperIntensity ?? 200,
            }
          : {
              multiplier: options.multiplier ?? 2.5,
              iterations: options.iterations ?? 2,
            }),
        combineMode: options.combineMode ?? 'union',
        maxRadiusMm: options.maxRadiusMm,
        maxGrowthVoxels: options.maxGrowthVoxels,
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireRegionGrowResultSchema, raw, '有界区域生长')
    const head = data.head ?? null
    const seg = data.segmentation ?? head ?? options.expectedHead
    return {
      segmentation: { id: seg.id, revision: seg.revision },
      head: head ? { id: head.id, revision: head.revision } : { id: seg.id, revision: seg.revision },
      changed: Boolean(data.changed),
      grownVoxelCount: data.grownVoxelCount ?? 0,
      grownVolumeMl: data.grownVolumeMl ?? 0,
    }
  }

  async computeSegmentationComponents(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly segmentId: string
    readonly connectivity?: '6-face' | '18-edge' | '26-corner' | undefined
    readonly minVoxels?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreComponentsResult> {
    const raw = await this.runOpAndWait('segmentation.components', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-comp-${options.segmentation.id}-${options.segmentation.revision}-${options.segmentId}-${options.connectivity ?? '6-face'}`,
      input: {
        segmentation: options.segmentation,
        segmentId: options.segmentId,
        connectivity: options.connectivity ?? '6-face',
        minVoxels: options.minVoxels ?? 1,
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireComponentsResultSchema, raw, '连通域分析')
    return {
      measurement: data.measurement ? { id: data.measurement.id, revision: data.measurement.revision } : null,
      totalComponentCount: data.totalComponentCount ?? data.components.length,
      filteredComponentCount: data.filteredComponentCount ?? data.components.length,
      components: data.components.map(c => ({
        componentId: c.componentId,
        rank: c.rank,
        voxelCount: c.voxelCount,
        volumeMm3: c.volumeMm3,
        volumeMl: c.volumeMl,
        centroidLPS: [c.centroidLPS[0], c.centroidLPS[1], c.centroidLPS[2]] as const,
      })),
    }
  }

  async compareSpatialGrids(
    projectId: string,
    source: ArtifactRef,
    target: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CoreCompareGridsResult> {
    const env = await this.execOp('spatial.compareGrids', {
      projectId,
      input: { source, target },
      signal,
    })
    const data = parseCorePayloadOrThrow(wireCompareGridsResultSchema, env.data, '空间网格比对')
    return {
      relation: data.relation,
      sameDimensions: data.sameDimensions,
      sameVoxelToWorld: data.sameVoxelToWorld,
      requiresResample: data.requiresResample,
      requiresExplicitFrameTransform: Boolean(data.requiresExplicitFrameTransform),
      explanation: data.explanation ?? '',
    }
  }

  async registerVolumes(options: {
    readonly projectId: string
    readonly fixedVolume: ArtifactRef
    readonly movingVolume: ArtifactRef
    readonly transformType?: 'rigid' | 'affine' | undefined
    readonly histogramBins?: number | undefined
    readonly maxIterations?: number | undefined
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreRegisterVolumesResult> {
    const transformType = options.transformType ?? 'rigid'
    const raw = await this.runOpAndWait('spatial.register', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-reg-${options.fixedVolume.id}-${options.movingVolume.id}-${transformType}-${Date.now()}`,
      input: {
        fixedVolume: options.fixedVolume,
        movingVolume: options.movingVolume,
        transformType,
        ...(options.histogramBins ? { histogramBins: options.histogramBins } : {}),
        ...(options.maxIterations ? { maxIterations: options.maxIterations } : {}),
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      timeoutMs: 300_000,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireRegisterResultSchema, raw, '多模态图像配准')
    return {
      registration: { id: data.registration.id, revision: data.registration.revision },
      transformType: data.transformType ?? transformType,
      finalMetricValue: data.finalMetricValue ?? null,
      iterations: data.iterations ?? 0,
      inverseRoundTripMaxErrorMm: data.inverseRoundTripMaxErrorMm ?? 0,
    }
  }

  async importFlirtRegistration(options: {
    readonly projectId: string
    readonly fixedVolume: ArtifactRef
    readonly movingVolume: ArtifactRef
    readonly flirtMatrixText: string
    readonly transformType?: 'rigid' | 'affine' | undefined
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreImportFlirtResult> {
    const transformType = options.transformType ?? 'affine'
    const raw = await this.runOpAndWait('spatial.importFlirtRegistration', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-flirt-${options.fixedVolume.id}-${options.movingVolume.id}-${Date.now()}`,
      input: {
        fixedVolume: options.fixedVolume,
        movingVolume: options.movingVolume,
        flirtMatrixText: options.flirtMatrixText,
        transformType,
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireFlirtResultSchema, raw, 'FLIRT 矩阵导入')
    return {
      registration: { id: data.registration.id, revision: data.registration.revision },
      transformType: data.transformType ?? transformType,
      determinantMovingToFixed: data.determinantMovingToFixed ?? null,
      inverseRoundTripMaxErrorMm: data.inverseRoundTripMaxErrorMm ?? 0,
    }
  }

  async resampleSpatialArtifact(options: {
    readonly projectId: string
    readonly source: ArtifactRef
    readonly targetGridArtifact: ArtifactRef
    readonly registration?: ArtifactRef | null | undefined
    readonly interpolation?: 'nearest' | 'linear' | 'bspline' | undefined
    readonly outsideValue?: number | undefined
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreResampleResult> {
    const raw = await this.runOpAndWait('spatial.resample', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-resample-${options.source.id}-${options.targetGridArtifact.id}-${Date.now()}`,
      input: {
        source: options.source,
        targetGridArtifact: options.targetGridArtifact,
        ...(options.registration ? { registration: options.registration } : {}),
        ...(options.interpolation ? { interpolation: options.interpolation } : {}),
        ...(options.outsideValue !== undefined ? { outsideValue: options.outsideValue } : {}),
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireResampleResultSchema, raw, '空间网格重采样')
    return {
      output: { id: data.output.id, revision: data.output.revision },
      outputKind: data.outputKind ?? 'volume',
    }
  }

  async computeSurfaceDistance(options: {
    readonly projectId: string
    readonly meshA: ArtifactRef
    readonly meshB: ArtifactRef
    readonly approximationMode?: 'exact-continuous-triangle' | 'vertex-sampled-approx' | undefined
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreSurfaceDistanceResult> {
    const mode = options.approximationMode ?? 'exact-continuous-triangle'
    const raw = await this.runOpAndWait('spatial.distance', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-sdist-${options.meshA.id}-${options.meshA.revision}-${options.meshB.id}-${options.meshB.revision}-${mode}`,
      input: {
        definition: 'surface-to-surface',
        meshA: options.meshA,
        meshB: options.meshB,
        approximationMode: mode,
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireSurfaceDistanceResultSchema, raw, '三维表面最小距离')
    return {
      measurement: data.measurement ? { id: data.measurement.id, revision: data.measurement.revision } : null,
      distanceMm: data.distanceMm,
      pointA: [data.pointA[0], data.pointA[1], data.pointA[2]] as const,
      pointB: [data.pointB[0], data.pointB[1], data.pointB[2]] as const,
      surfacesIntersect: data.surfacesIntersect ?? null,
      approximationMode: data.approximationMode ?? mode,
    }
  }

  async inspectSurfaceDistance(
    projectId: string,
    measurement: ArtifactRef,
    signal?: AbortSignal,
  ): Promise<CoreSurfaceDistanceResult> {
    const env = await this.execOp('spatial.inspectDistance', {
      projectId,
      input: { measurement },
      signal,
    })
    const data = parseCorePayloadOrThrow(wireSurfaceDistanceResultSchema, env.data, '三维距离测量详情')
    return {
      measurement: data.measurement ? { id: data.measurement.id, revision: data.measurement.revision } : measurement,
      distanceMm: data.distanceMm,
      pointA: [data.pointA[0], data.pointA[1], data.pointA[2]] as const,
      pointB: [data.pointB[0], data.pointB[1], data.pointB[2]] as const,
      surfacesIntersect: data.surfacesIntersect ?? null,
      approximationMode: data.approximationMode ?? 'exact-continuous-triangle',
    }
  }

  async computeVascularTerritory(options: {
    readonly projectId: string
    readonly segmentation: ArtifactRef
    readonly organSegmentId: string
    readonly vesselSegmentIds: readonly string[]
    readonly name?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly onJobId?: ((jobId: string) => void) | undefined
    readonly onJobProgress?: ((snapshot: CoreJobSnapshot) => void) | undefined
  }): Promise<CoreVascularTerritoryResult> {
    const raw = await this.runOpAndWait('vascular.territory', {
      projectId: options.projectId,
      idempotencyKey: `clinmesh-vterr-${options.segmentation.id}-${options.segmentation.revision}-${options.organSegmentId}-${Date.now()}`,
      input: {
        segmentation: options.segmentation,
        organSegmentId: options.organSegmentId,
        vesselSegmentIds: [...options.vesselSegmentIds],
        computeCenterline: false,
        ...(options.name?.trim() ? { name: options.name.trim() } : {}),
      },
      signal: options.signal,
      onJobId: options.onJobId,
      onProgress: options.onJobProgress,
    })
    const data = parseCorePayloadOrThrow(wireVascularTerritoryResultSchema, raw, '血管流域分区')
    return {
      territorySegmentation: {
        id: data.territorySegmentation.id,
        revision: data.territorySegmentation.revision,
      },
      measurement: data.measurement ? { id: data.measurement.id, revision: data.measurement.revision } : null,
      organVolumeMl: data.organVolumeMl ?? 0,
      conserved: Boolean(data.conserved),
      territories: data.territories.map(t => ({
        vesselSegmentId: t.vesselSegmentId,
        vesselLabel: t.vesselLabel,
        territorySegmentId: t.territorySegmentId,
        territoryLabel: t.territoryLabel,
        volumeMl: t.volumeMl,
        fractionOfOrgan: t.fractionOfOrgan,
      })),
    }
  }
}
