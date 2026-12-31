import {
  extractVolumeDescriptor,
  type CoreVolumeDescriptor,
  type MedicalSpatialCoreClient,
} from './core-client.ts'
import {
  describePlaneGeometry,
  extractAxisMappedPlaneUint8,
  isHuStudy,
  voxelToWorldLPS,
  type ArtifactRef,
  type MprPlane,
  type PlaneGeometryDescriptor,
  type RegularGrid,
  type VoxelDtype,
} from './mpr-geometry.ts'

export interface SegmentIntensityStats {
  readonly voxelCount: number
  readonly meanHu: number
  readonly stdHu: number
  /** Diagonal length of the axis-aligned bounding box in LPS mm (upper bound on diameter). */
  readonly boundingDiagonalMm: number | null
}

export interface MaskCacheStats {
  readonly entryCount: number
  readonly totalBytes: number
  readonly maxBytes: number
}

const DEFAULT_MAX_MASK_CACHE_BYTES = 256 * 1024 * 1024

type TypedVolumeArray = Int16Array | Uint16Array | Uint8Array | Float32Array

export interface NativeVolumeStoreSnapshot {
  readonly hydratedSlices: number
  readonly totalSlices: number
  readonly firstSliceReady: boolean
  readonly volumeReady: boolean
  readonly maskVersion: number
  readonly maskEvictionVersion: number
  readonly descriptor: CoreVolumeDescriptor | null
  readonly autoWindowLevel: { readonly width: number; readonly level: number } | null
  readonly error: Error | null
}

function bytesPerVoxel(dtype: VoxelDtype): number {
  switch (dtype) {
    case 'uint8':
      return 1
    case 'int16':
    case 'uint16':
      return 2
    case 'float32':
      return 4
  }
}

function allocateTypedArray(dtype: VoxelDtype, length: number): TypedVolumeArray {
  switch (dtype) {
    case 'uint8':
      return new Uint8Array(length)
    case 'uint16':
      return new Uint16Array(length)
    case 'float32':
      return new Float32Array(length)
    case 'int16':
      return new Int16Array(length)
  }
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff

function viewAlignedLittleEndianVoxels(
  bytes: Uint8Array,
  byteOffset: number,
  voxelCount: number,
  dtype: VoxelDtype,
): TypedVolumeArray | null {
  if (dtype === 'uint8') {
    return bytes.subarray(byteOffset, byteOffset + voxelCount)
  }
  if (!IS_LITTLE_ENDIAN) return null
  const bpv = bytesPerVoxel(dtype)
  const absoluteOffset = bytes.byteOffset + byteOffset
  if (absoluteOffset % bpv !== 0) return null
  if (dtype === 'int16') return new Int16Array(bytes.buffer, absoluteOffset, voxelCount)
  if (dtype === 'uint16') return new Uint16Array(bytes.buffer, absoluteOffset, voxelCount)
  return new Float32Array(bytes.buffer, absoluteOffset, voxelCount)
}

export function decodeLittleEndianVoxels(
  bytes: Uint8Array,
  byteOffset: number,
  voxelCount: number,
  dtype: VoxelDtype,
): TypedVolumeArray {
  const alignedView = viewAlignedLittleEndianVoxels(bytes, byteOffset, voxelCount, dtype)
  if (alignedView !== null) {
    return alignedView.slice()
  }
  const bpv = bytesPerVoxel(dtype)
  const byteLength = voxelCount * bpv
  if (IS_LITTLE_ENDIAN) {
    const alignedCopy = bytes.slice(byteOffset, byteOffset + byteLength)
    if (dtype === 'int16') return new Int16Array(alignedCopy.buffer, 0, voxelCount)
    if (dtype === 'uint16') return new Uint16Array(alignedCopy.buffer, 0, voxelCount)
    return new Float32Array(alignedCopy.buffer, 0, voxelCount)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, byteLength)
  if (dtype === 'int16') {
    const out = new Int16Array(voxelCount)
    for (let i = 0; i < voxelCount; i += 1) out[i] = view.getInt16(i * 2, true)
    return out
  }
  if (dtype === 'uint16') {
    const out = new Uint16Array(voxelCount)
    for (let i = 0; i < voxelCount; i += 1) out[i] = view.getUint16(i * 2, true)
    return out
  }
  const out = new Float32Array(voxelCount)
  for (let i = 0; i < voxelCount; i += 1) out[i] = view.getFloat32(i * 4, true)
  return out
}

function copyLittleEndianVoxelsInto(
  dest: TypedVolumeArray,
  destOffset: number,
  bytes: Uint8Array,
  byteOffset: number,
  voxelCount: number,
  dtype: VoxelDtype,
): void {
  const alignedView = viewAlignedLittleEndianVoxels(bytes, byteOffset, voxelCount, dtype)
  if (alignedView !== null) {
    dest.set(alignedView, destOffset)
    return
  }
  dest.set(decodeLittleEndianVoxels(bytes, byteOffset, voxelCount, dtype), destOffset)
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message.toLowerCase().includes('abort'))
}

/**
 * Shared progressive 3D volume + per-segment 3D mask cache for one pinned study.
 * Loads the initial middle axial slice immediately via HTTP 206 Range for sub-100ms
 * first-frame painting, then hydrates remaining slices in 16-slice chunks for real-time
 * Coronal and Sagittal MPR.
 */
export class NativeVolumeStore {
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly #client: MedicalSpatialCoreClient
  #abortController = new AbortController()
  readonly #listeners = new Set<() => void>()

  #descriptor: CoreVolumeDescriptor | null = null
  #volumeData: TypedVolumeArray | null = null
  #sliceLoaded: Uint8Array = new Uint8Array(0)
  #sliceSlopes: Float32Array = new Float32Array(0)
  #sliceIntercepts: Float32Array = new Float32Array(0)
  #nx = 0
  #ny = 0
  #nz = 0
  #slicePixels = 0
  #unloadedFillValue = -1000
  #planeDescs: Readonly<Record<MprPlane, PlaneGeometryDescriptor>> | null = null
  #autoWindowLevel: { readonly width: number; readonly level: number } | null = null
  #hydratedCount = 0
  #firstSliceReady = false
  #volumeReady = false
  #error: Error | null = null
  #disposed = false
  #maskVersion = 0
  #maskEvictionVersion = 0
  readonly #maxMaskCacheBytes: number
  #maskCacheBytes = 0
  readonly #masks3D = new Map<string, Uint8Array>()
  readonly #inFlightMasks = new Map<string, Promise<void>>()
  #cachedSnapshot: NativeVolumeStoreSnapshot | null = null
  #pendingEmitTimer: number | null = null
  #pendingEmitKind: 'raf' | 'timeout' | null = null

  constructor(options: {
    readonly client: MedicalSpatialCoreClient
    readonly projectId: string
    readonly volumeRef: ArtifactRef
    readonly maxMaskCacheBytes?: number | undefined
  }) {
    this.#client = options.client
    this.projectId = options.projectId
    this.volumeRef = { ...options.volumeRef }
    this.#maxMaskCacheBytes = Math.max(
      1,
      options.maxMaskCacheBytes ?? DEFAULT_MAX_MASK_CACHE_BYTES,
    )
  }

  get grid(): RegularGrid | null {
    return this.#descriptor?.grid ?? null
  }

  get descriptor(): CoreVolumeDescriptor | null {
    return this.#descriptor
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #cancelScheduledEmit(): void {
    if (this.#pendingEmitTimer === null) return
    if (this.#pendingEmitKind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.#pendingEmitTimer)
    } else {
      clearTimeout(this.#pendingEmitTimer)
    }
    this.#pendingEmitTimer = null
    this.#pendingEmitKind = null
  }

  #emit(): void {
    this.#cancelScheduledEmit()
    this.#cachedSnapshot = null
    for (const listener of this.#listeners) {
      listener()
    }
  }

  #scheduleHydrationEmit(): void {
    if (this.#disposed || this.#pendingEmitTimer !== null) return
    const flush = () => {
      this.#pendingEmitTimer = null
      this.#pendingEmitKind = null
      if (this.#disposed) return
      this.#cachedSnapshot = null
      for (const listener of this.#listeners) {
        listener()
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      this.#pendingEmitKind = 'raf'
      this.#pendingEmitTimer = requestAnimationFrame(flush)
    } else {
      this.#pendingEmitKind = 'timeout'
      this.#pendingEmitTimer = setTimeout(flush, 16) as unknown as number
    }
  }

  getSnapshot(): NativeVolumeStoreSnapshot {
    if (this.#cachedSnapshot === null) {
      this.#cachedSnapshot = {
        hydratedSlices: this.#hydratedCount,
        totalSlices: this.#nz,
        firstSliceReady: this.#firstSliceReady,
        volumeReady: this.#volumeReady,
        maskVersion: this.#maskVersion,
        maskEvictionVersion: this.#maskEvictionVersion,
        descriptor: this.#descriptor,
        autoWindowLevel: this.#autoWindowLevel,
        error: this.#error,
      }
    }
    return this.#cachedSnapshot
  }

  hasAxialSlice(z: number): boolean {
    return this.#volumeData !== null && z >= 0 && z < this.#nz && this.#sliceLoaded[z] === 1
  }

  #writeSliceFromBytes(
    z: number,
    bytes: Uint8Array,
    byteOffset: number,
    slope: number,
    intercept: number,
    dtype: VoxelDtype,
  ): void {
    if (this.#volumeData === null) {
      this.#volumeData = allocateTypedArray(dtype, this.#slicePixels * this.#nz)
    }
    copyLittleEndianVoxelsInto(this.#volumeData, z * this.#slicePixels, bytes, byteOffset, this.#slicePixels, dtype)
    this.#sliceSlopes[z] = slope
    this.#sliceIntercepts[z] = intercept
    if (this.#sliceLoaded[z] === 0) {
      this.#sliceLoaded[z] = 1
      this.#hydratedCount += 1
    }
  }

  async startHydration(initialSliceFraction = 0.5): Promise<void> {
    if (this.#disposed) return
    const signal = this.#abortController.signal

    try {
      const detail = await this.#client.getArtifactRevision(
        this.volumeRef.id,
        this.volumeRef.revision,
        this.projectId,
        signal,
      )
      if (this.#disposed || signal.aborted) return
      const desc = extractVolumeDescriptor(detail)
      if (!desc) {
        throw new Error('三维体数据元信息不完整，无法解析体素网格。')
      }
      this.#descriptor = desc
      const [nx, ny, nz] = desc.grid.dimensionsXYZ
      this.#nx = nx
      this.#ny = ny
      this.#nz = nz
      this.#slicePixels = nx * ny
      this.#volumeData = allocateTypedArray(desc.dtype, this.#slicePixels * nz)
      this.#unloadedFillValue = isHuStudy(desc.intensityUnit, desc.modality) ? -1000 : 0
      this.#planeDescs = {
        axial: describePlaneGeometry(desc.grid, 'axial'),
        coronal: describePlaneGeometry(desc.grid, 'coronal'),
        sagittal: describePlaneGeometry(desc.grid, 'sagittal'),
      }
      this.#autoWindowLevel = null
      this.#sliceLoaded = new Uint8Array(nz)
      this.#sliceSlopes = new Float32Array(nz).fill(desc.defaultSlope)
      this.#sliceIntercepts = new Float32Array(nz).fill(desc.defaultIntercept)
      this.#emit()

      const bpv = bytesPerVoxel(desc.dtype)
      const sliceBytes = this.#slicePixels * bpv
      const firstZ = Math.max(0, Math.min(nz - 1, Math.floor((nz - 1) * initialSliceFraction)))

      // Step 1: Immediate single middle axial slice for instant first frame
      await this.#loadSliceRange(desc, firstZ, firstZ + 1, sliceBytes, signal)
      if (this.#disposed || signal.aborted) return
      this.#recomputeAutoWindowLevelIfNeeded()
      this.#firstSliceReady = true
      this.#error = null
      this.#emit()

      // Step 2: Stream remaining slices concurrently in 32-slice HTTP 206 Range chunks,
      // prioritizing chunks nearest the initial slice so immediate scrolling & center MPR sharpen first.
      const CHUNK = 32
      const CONCURRENCY = 4
      const pendingChunks: Array<{ readonly startZ: number; readonly endZ: number; readonly distance: number }> = []
      for (let startZ = 0; startZ < nz; startZ += CHUNK) {
        const endZ = Math.min(nz, startZ + CHUNK)
        let missing = false
        for (let z = startZ; z < endZ; z += 1) {
          if (this.#sliceLoaded[z] === 0) {
            missing = true
            break
          }
        }
        if (!missing) continue
        const midZ = (startZ + endZ - 1) / 2
        pendingChunks.push({ startZ, endZ, distance: Math.abs(midZ - firstZ) })
      }
      pendingChunks.sort((a, b) => a.distance - b.distance)

      let nextChunkIndex = 0
      let firstError: unknown = null
      const workerCount = Math.min(CONCURRENCY, pendingChunks.length)
      const runWorker = async () => {
        while (!this.#disposed && !signal.aborted && firstError === null) {
          const index = nextChunkIndex
          if (index >= pendingChunks.length) return
          nextChunkIndex += 1
          const chunk = pendingChunks[index]!
          try {
            await this.#loadSliceRange(desc, chunk.startZ, chunk.endZ, sliceBytes, signal)
          } catch (err) {
            if (firstError === null) firstError = err
            return
          }
          if (this.#disposed || signal.aborted) return
          this.#scheduleHydrationEmit()
        }
      }

      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
      }
      if (firstError !== null) {
        throw firstError
      }
      if (this.#disposed || signal.aborted) return

      if (this.#hydratedCount >= nz) {
        this.#recomputeAutoWindowLevelIfNeeded()
        this.#volumeReady = true
        this.#emit()
      }
    } catch (err) {
      if (this.#disposed || signal.aborted || isAbortLike(err)) return
      this.#error = err instanceof Error ? err : new Error(String(err))
      this.#emit()
    }
  }

  async #loadSliceRange(
    desc: CoreVolumeDescriptor,
    startZ: number,
    endZ: number,
    sliceBytes: number,
    signal: AbortSignal,
  ): Promise<void> {
    const count = endZ - startZ
    const rangeStart = desc.byteOffset + startZ * sliceBytes
    const expectedBytes = count * sliceBytes
    const rangeEnd = rangeStart + expectedBytes - 1
    const res = await this.#client.readAsset(desc.assetId, {
      projectId: this.projectId,
      range: { start: rangeStart, end: rangeEnd },
      signal,
    })
    if (this.#disposed || signal.aborted) return
    if (res.byteLength < expectedBytes) {
      throw new Error(`影像切片字节长度不足（期望 ${expectedBytes}，实际 ${res.byteLength}）。`)
    }
    for (let idx = 0; idx < count; idx += 1) {
      const z = startZ + idx
      if (this.#sliceLoaded[z] === 1) continue
      const rescale = desc.sliceRescale.get(z)
      this.#writeSliceFromBytes(
        z,
        res.bytes,
        idx * sliceBytes,
        rescale?.slope ?? desc.defaultSlope,
        rescale?.intercept ?? desc.defaultIntercept,
        desc.dtype,
      )
    }
  }

  #recomputeAutoWindowLevelIfNeeded(): void {
    const desc = this.#descriptor
    const data = this.#volumeData
    if (!desc || !data || this.#hydratedCount === 0) return
    if (isHuStudy(desc.intensityUnit, desc.modality)) return
    if (
      typeof desc.recommendedWindowWidth === 'number'
      && desc.recommendedWindowWidth > 0
      && typeof desc.recommendedWindowLevel === 'number'
    ) {
      return
    }
    const maxSamples = 4_096
    const totalLoadedVoxels = this.#hydratedCount * this.#slicePixels
    const stride = Math.max(1, Math.floor(totalLoadedVoxels / maxSamples))
    const samples: number[] = []
    let seen = 0
    for (let z = 0; z < this.#nz; z += 1) {
      if (this.#sliceLoaded[z] === 0) continue
      const slope = this.#sliceSlopes[z] ?? 1
      const intercept = this.#sliceIntercepts[z] ?? 0
      const base = z * this.#slicePixels
      for (let i = 0; i < this.#slicePixels; i += 1) {
        if (seen % stride === 0) {
          const v = data[base + i]! * slope + intercept
          if (Number.isFinite(v)) samples.push(v)
        }
        seen += 1
      }
    }
    if (samples.length < 2) return
    samples.sort((a, b) => a - b)
    const p2 = samples[Math.floor((samples.length - 1) * 0.02)]!
    const p98 = samples[Math.floor((samples.length - 1) * 0.98)]!
    const span = p98 - p2
    const minVal = samples[0]!
    const maxVal = samples[samples.length - 1]!
    const effectiveLow = span > 1e-4 ? p2 : minVal
    const effectiveHigh = span > 1e-4 ? p98 : maxVal
    const width = Math.max(1, effectiveHigh - effectiveLow)
    const level = (effectiveLow + effectiveHigh) / 2
    this.#autoWindowLevel = { width, level }
  }

  sampleHuAtVoxel(x: number, y: number, z: number): number | null {
    if (this.#volumeData === null || x < 0 || x >= this.#nx || y < 0 || y >= this.#ny || z < 0 || z >= this.#nz) {
      return null
    }
    if (this.#sliceLoaded[z] === 0) return null
    const raw = this.#volumeData[z * this.#slicePixels + y * this.#nx + x]!
    return raw * this.#sliceSlopes[z]! + this.#sliceIntercepts[z]!
  }

  extractPlaneHu(plane: MprPlane, sliceIndex: number): Float32Array | null {
    const data = this.#volumeData
    const planeDesc = this.#planeDescs?.[plane]
    if (data === null || !planeDesc) return null
    if (sliceIndex < 0 || sliceIndex >= planeDesc.sliceCount) return null

    // Fast path for standard unflipped k-slice axial views (zero index arithmetic overhead)
    if (planeDesc.sliceAxis === 2 && planeDesc.uAxis === 0 && planeDesc.vAxis === 1 && !planeDesc.flipU && !planeDesc.flipV) {
      if (this.#sliceLoaded[sliceIndex] === 0) return null
      const out = new Float32Array(this.#slicePixels)
      const base = sliceIndex * this.#slicePixels
      const slope = this.#sliceSlopes[sliceIndex]!
      const intercept = this.#sliceIntercepts[sliceIndex]!
      for (let i = 0; i < this.#slicePixels; i += 1) {
        out[i] = data[base + i]! * slope + intercept
      }
      return out
    }

    if (planeDesc.sliceAxis === 2 && this.#sliceLoaded[sliceIndex] === 0) return null
    if (this.#hydratedCount === 0) return null

    const imgW = planeDesc.width
    const imgH = planeDesc.height
    const out = new Float32Array(imgW * imgH)
    const dims = [this.#nx, this.#ny, this.#nz] as const
    const strides = [1, this.#nx, this.#slicePixels] as const
    const sliceOffset = sliceIndex * strides[planeDesc.sliceAxis]
    const uDim = dims[planeDesc.uAxis]
    const vDim = dims[planeDesc.vAxis]
    const uStride = strides[planeDesc.uAxis]
    const vStride = strides[planeDesc.vAxis]
    const fill = this.#unloadedFillValue

    if (planeDesc.sliceAxis === 2) {
      const slope = this.#sliceSlopes[sliceIndex]!
      const intercept = this.#sliceIntercepts[sliceIndex]!
      for (let v = 0; v < imgH; v += 1) {
        const vc = planeDesc.flipV ? vDim - 1 - v : v
        const rowBase = sliceOffset + vc * vStride
        const dstRow = v * imgW
        for (let u = 0; u < imgW; u += 1) {
          const uc = planeDesc.flipU ? uDim - 1 - u : u
          out[dstRow + u] = data[rowBase + uc * uStride]! * slope + intercept
        }
      }
      return out
    }

    if (planeDesc.vAxis === 2) {
      for (let v = 0; v < imgH; v += 1) {
        const z = planeDesc.flipV ? vDim - 1 - v : v
        const dstRow = v * imgW
        if (this.#sliceLoaded[z] === 0) {
          out.fill(fill, dstRow, dstRow + imgW)
          continue
        }
        const rowBase = sliceOffset + z * vStride
        const slope = this.#sliceSlopes[z]!
        const intercept = this.#sliceIntercepts[z]!
        for (let u = 0; u < imgW; u += 1) {
          const uc = planeDesc.flipU ? uDim - 1 - u : u
          out[dstRow + u] = data[rowBase + uc * uStride]! * slope + intercept
        }
      }
      return out
    }

    // uAxis === 2 (e.g. sagittal/coronal acquired volume sliced along non-k axis)
    for (let v = 0; v < imgH; v += 1) {
      const vc = planeDesc.flipV ? vDim - 1 - v : v
      const rowBase = sliceOffset + vc * vStride
      const dstRow = v * imgW
      for (let u = 0; u < imgW; u += 1) {
        const z = planeDesc.flipU ? uDim - 1 - u : u
        if (this.#sliceLoaded[z] === 0) {
          out[dstRow + u] = fill
          continue
        }
        out[dstRow + u] = data[rowBase + z * uStride]! * this.#sliceSlopes[z]! + this.#sliceIntercepts[z]!
      }
    }
    return out
  }

  #maskCacheKey(segRef: ArtifactRef, segmentId: string): string {
    return `${segRef.id}@${segRef.revision}:${segmentId}`
  }

  #touchMaskLru(key: string): Uint8Array | undefined {
    const existing = this.#masks3D.get(key)
    if (existing === undefined) return undefined
    this.#masks3D.delete(key)
    this.#masks3D.set(key, existing)
    return existing
  }

  #putMaskLru(key: string, mask3D: Uint8Array): void {
    const prev = this.#masks3D.get(key)
    if (prev !== undefined) {
      this.#maskCacheBytes -= prev.byteLength
      this.#masks3D.delete(key)
    }
    this.#masks3D.set(key, mask3D)
    this.#maskCacheBytes += mask3D.byteLength
    this.#evictMasksIfNeeded(key)
  }

  #deleteMaskLru(key: string): boolean {
    const prev = this.#masks3D.get(key)
    if (prev === undefined) return false
    this.#maskCacheBytes = Math.max(0, this.#maskCacheBytes - prev.byteLength)
    this.#masks3D.delete(key)
    return true
  }

  #evictMasksIfNeeded(protectedKey?: string): void {
    if (this.#maskCacheBytes <= this.#maxMaskCacheBytes) return
    let evicted = false
    for (const key of this.#masks3D.keys()) {
      if (this.#maskCacheBytes <= this.#maxMaskCacheBytes) break
      if (key === protectedKey) continue
      if (this.#deleteMaskLru(key)) {
        evicted = true
      }
    }
    if (evicted) {
      this.#maskEvictionVersion += 1
    }
  }

  getMaskCacheStats(): MaskCacheStats {
    return {
      entryCount: this.#masks3D.size,
      totalBytes: this.#maskCacheBytes,
      maxBytes: this.#maxMaskCacheBytes,
    }
  }

  getMaxResidentMaskCount(voxelCount?: number): number {
    const effectiveVoxels = voxelCount ?? (this.#slicePixels * this.#nz)
    if (effectiveVoxels <= 0) return 1
    return Math.max(1, Math.floor(this.#maxMaskCacheBytes / effectiveVoxels))
  }

  hasSegmentMask3D(segRef: ArtifactRef, segmentId: string): boolean {
    return this.#masks3D.has(this.#maskCacheKey(segRef, segmentId))
  }

  setSegmentMask3D(segRef: ArtifactRef, segmentId: string, mask3D: Uint8Array): void {
    this.#putMaskLru(this.#maskCacheKey(segRef, segmentId), mask3D)
    this.#maskVersion += 1
    this.#emit()
  }

  invalidateSegmentMask(segRef: ArtifactRef, segmentId: string): void {
    if (this.#deleteMaskLru(this.#maskCacheKey(segRef, segmentId))) {
      this.#maskVersion += 1
      this.#maskEvictionVersion += 1
      this.#emit()
    }
  }

  /**
   * Evicts cached 3D masks belonging to obsolete revisions of an artifact so
   * continuous stroke/undo/redo edits do not accumulate stale gigabytes in RAM.
   */
  evictArtifactRevisions(artifactId: string, keepRevision?: number): number {
    const prefix = `${artifactId}@`
    const keepPrefix = keepRevision === undefined ? null : `${artifactId}@${keepRevision}:`
    let evicted = 0
    for (const key of this.#masks3D.keys()) {
      if (!key.startsWith(prefix)) continue
      if (keepPrefix !== null && key.startsWith(keepPrefix)) continue
      if (this.#deleteMaskLru(key)) {
        evicted += 1
      }
    }
    if (evicted > 0) {
      this.#maskVersion += 1
      this.#maskEvictionVersion += 1
      this.#emit()
    }
    return evicted
  }

  getSegmentMask3D(segRef: ArtifactRef, segmentId: string): Uint8Array | null {
    return this.#touchMaskLru(this.#maskCacheKey(segRef, segmentId)) ?? null
  }

  #decodeMaskSlicesInto(
    target: Uint8Array,
    res: Awaited<ReturnType<MedicalSpatialCoreClient['readSegmentationMask']>>,
    zStart: number,
    zEnd: number,
  ): void {
    const dz = zEnd - zStart
    for (let localZ = 0; localZ < dz; localZ += 1) {
      const z = zStart + localZ
      const dstOffset = z * this.#slicePixels
      if (res.empty || res.rawBytes.byteLength === 0) {
        target.fill(0, dstOffset, dstOffset + this.#slicePixels)
        continue
      }
      if (res.encoding === 'u8-base64') {
        const srcStart = localZ * this.#slicePixels
        const slice = res.rawBytes.subarray(srcStart, srcStart + this.#slicePixels)
        target.set(slice, dstOffset)
      } else {
        const stride = res.rowStrideBytes
        const sliceOffset = localZ * this.#ny * stride
        for (let y = 0; y < this.#ny; y += 1) {
          const rowByteOffset = sliceOffset + y * stride
          const rowDst = dstOffset + y * this.#nx
          for (let x = 0; x < this.#nx; x += 1) {
            const byteVal = res.rawBytes[rowByteOffset + (x >> 3)] ?? 0
            target[rowDst + x] = (byteVal >> (x & 7)) & 1
          }
        }
      }
    }
  }

  /**
   * Incrementally refreshes a modified segment after a single-slice axial edit by
   * reusing the cached 3D mask from `prevSegRef` and fetching only the edited `zSlice`,
   * while retiring the obsolete revision entry. Falls back to full hydration for
   * coronal/sagittal edits or cold cache.
   */
  async refreshSegmentAfterEdit(options: {
    readonly prevSegRef: ArtifactRef | null
    readonly nextSegRef: ArtifactRef
    readonly segmentId: string
    readonly plane?: MprPlane | undefined
    readonly sliceIndex?: number | undefined
  }): Promise<void> {
    if (this.#disposed || this.#slicePixels === 0 || this.#nz === 0) return
    const { prevSegRef, nextSegRef, segmentId, plane, sliceIndex } = options
    const prevKey = prevSegRef ? this.#maskCacheKey(prevSegRef, segmentId) : null
    const nextKey = this.#maskCacheKey(nextSegRef, segmentId)
    const prevMask = prevKey ? this.#masks3D.get(prevKey) : undefined
    const planeDesc = plane ? this.#planeDescs?.[plane] : undefined
    const isKAxisSlice = planeDesc ? planeDesc.sliceAxis === 2 : plane === 'axial'
    const canIncrementalAxial = isKAxisSlice
      && typeof sliceIndex === 'number'
      && Number.isInteger(sliceIndex)
      && sliceIndex >= 0
      && sliceIndex < this.#nz
      && prevMask !== undefined
      && prevMask.length === this.#slicePixels * this.#nz

    if (!canIncrementalAxial) {
      await this.hydrateSegmentMask(nextSegRef, segmentId, true)
      if (prevSegRef && prevSegRef.id === nextSegRef.id && prevSegRef.revision !== nextSegRef.revision) {
        this.evictArtifactRevisions(nextSegRef.id, nextSegRef.revision)
      }
      return
    }

    const signal = this.#abortController.signal
    try {
      const res = await this.#client.readSegmentationMask({
        projectId: this.projectId,
        segmentation: nextSegRef,
        segmentId,
        zSlice: sliceIndex,
        signal,
      })
      if (this.#disposed || signal.aborted) return
      // Re-use or clone the previous 3D buffer so unchanged slices require zero network fetches.
      const updated = prevKey === nextKey ? prevMask : new Uint8Array(prevMask)
      this.#decodeMaskSlicesInto(updated, res, sliceIndex, sliceIndex + 1)
      if (prevKey && prevKey !== nextKey) {
        this.#deleteMaskLru(prevKey)
      }
      this.#putMaskLru(nextKey, updated)
      if (prevSegRef && prevSegRef.id === nextSegRef.id && prevSegRef.revision !== nextSegRef.revision) {
        // Carry forward untouched sibling segment masks under the new revision key and evict stale ones.
        const oldPrefix = `${prevSegRef.id}@${prevSegRef.revision}:`
        for (const [key, buf] of Array.from(this.#masks3D.entries())) {
          if (!key.startsWith(oldPrefix)) continue
          const siblingSegId = key.slice(oldPrefix.length)
          if (siblingSegId === segmentId) continue
          const promotedKey = this.#maskCacheKey(nextSegRef, siblingSegId)
          this.#deleteMaskLru(key)
          if (!this.#masks3D.has(promotedKey)) {
            this.#putMaskLru(promotedKey, buf)
          }
        }
      }
      this.#maskVersion += 1
      this.#emit()
    } catch {
      await this.hydrateSegmentMask(nextSegRef, segmentId, true)
    }
  }

  async hydrateSegmentMask(segRef: ArtifactRef, segmentId: string, force = false): Promise<void> {
    if (this.#disposed || this.#slicePixels === 0 || this.#nz === 0) return
    const key = this.#maskCacheKey(segRef, segmentId)
    if (!force && (this.#masks3D.has(key) || this.#inFlightMasks.has(key))) return
    const signal = this.#abortController.signal

    const promise = (async () => {
      try {
        const totalVoxels = this.#slicePixels * this.#nz
        const full = new Uint8Array(totalVoxels)
        const batchSlices = Math.min(32, Math.max(8, this.#nz))
        let hasAny = false

        for (let zStart = 0; zStart < this.#nz; zStart += batchSlices) {
          if (this.#disposed || signal.aborted) return
          const zEnd = Math.min(this.#nz, zStart + batchSlices)
          const res = await this.#client.readSegmentationMask({
            projectId: this.projectId,
            segmentation: segRef,
            segmentId,
            zRange: [zStart, zEnd],
            signal,
          })
          if (this.#disposed || signal.aborted) return
          if (res.empty || res.rawBytes.byteLength === 0) continue
          hasAny = true
          this.#decodeMaskSlicesInto(full, res, zStart, zEnd)
        }

        if (this.#disposed || signal.aborted) return
        this.#putMaskLru(key, hasAny ? full : new Uint8Array(totalVoxels))
        this.#maskVersion += 1
        this.#emit()
      } catch {
        // Non-fatal: mask overlay can still be refreshed after next commit.
      } finally {
        this.#inFlightMasks.delete(key)
      }
    })()

    this.#inFlightMasks.set(key, promise)
    await promise
  }

  extractPlaneMask(segRef: ArtifactRef, segmentId: string, plane: MprPlane, sliceIndex: number): Uint8Array | null {
    const mask3D = this.#touchMaskLru(this.#maskCacheKey(segRef, segmentId))
    const planeDesc = this.#planeDescs?.[plane]
    const grid = this.#descriptor?.grid
    if (!mask3D || !planeDesc || !grid || this.#nz === 0) return null
    return extractAxisMappedPlaneUint8(mask3D, grid, planeDesc, sliceIndex)
  }

  computeSegmentIntensityStats(segRef: ArtifactRef, segmentId: string): SegmentIntensityStats | null {
    const mask3D = this.#masks3D.get(this.#maskCacheKey(segRef, segmentId))
    const grid = this.#descriptor?.grid
    if (!mask3D || !this.#volumeData || !grid || this.#nz === 0) return null

    let count = 0
    let mean = 0
    let m2 = 0
    let minX = this.#nx; let maxX = -1
    let minY = this.#ny; let maxY = -1
    let minZ = this.#nz; let maxZ = -1

    for (let z = 0; z < this.#nz; z += 1) {
      if (this.#sliceLoaded[z] !== 1) continue
      const slope = this.#sliceSlopes[z] ?? 1
      const intercept = this.#sliceIntercepts[z] ?? 0
      const sliceBase = z * this.#slicePixels
      for (let y = 0; y < this.#ny; y += 1) {
        const rowBase = sliceBase + y * this.#nx
        for (let x = 0; x < this.#nx; x += 1) {
          const idx = rowBase + x
          if (mask3D[idx] === 0) continue
          const val = this.#volumeData[idx]! * slope + intercept
          count += 1
          const delta = val - mean
          mean += delta / count
          m2 += delta * (val - mean)
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
          if (z < minZ) minZ = z
          if (z > maxZ) maxZ = z
        }
      }
    }
    if (count === 0) return null
    const pMin = voxelToWorldLPS(grid, [minX, minY, minZ])
    const pMax = voxelToWorldLPS(grid, [maxX + 1, maxY + 1, maxZ + 1])
    const diagMm = Math.hypot(pMax[0] - pMin[0], pMax[1] - pMin[1], pMax[2] - pMin[2])
    const safeDiag = Number.isFinite(diagMm) ? diagMm : null
    return {
      voxelCount: count,
      meanHu: mean,
      stdHu: count > 1 ? Math.sqrt(m2 / count) : 0,
      boundingDiagonalMm: safeDiag,
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelScheduledEmit()
    this.#abortController.abort()
    this.#listeners.clear()
    this.#masks3D.clear()
    this.#maskCacheBytes = 0
    this.#inFlightMasks.clear()
    this.#volumeData = null
  }
}
