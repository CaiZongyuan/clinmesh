import {
  extractVolumeDescriptor,
  type CoreVolumeDescriptor,
  type MedicalSpatialCoreClient,
} from './core-client.ts'
import { voxelToWorldLPS, type ArtifactRef, type MprPlane, type RegularGrid, type VoxelDtype } from './mpr-geometry.ts'

export interface SegmentIntensityStats {
  readonly voxelCount: number
  readonly meanHu: number
  readonly stdHu: number
  readonly maxDiameterMm: number | null
}

type TypedVolumeArray = Int16Array | Uint16Array | Uint8Array | Float32Array

export interface NativeVolumeStoreSnapshot {
  readonly hydratedSlices: number
  readonly totalSlices: number
  readonly firstSliceReady: boolean
  readonly volumeReady: boolean
  readonly maskVersion: number
  readonly descriptor: CoreVolumeDescriptor | null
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
  #flipZ = false
  #hydratedCount = 0
  #firstSliceReady = false
  #volumeReady = false
  #error: Error | null = null
  #disposed = false
  #maskVersion = 0
  readonly #masks3D = new Map<string, Uint8Array>()
  readonly #inFlightMasks = new Map<string, Promise<void>>()
  #cachedSnapshot: NativeVolumeStoreSnapshot | null = null
  #pendingEmitTimer: number | null = null
  #pendingEmitKind: 'raf' | 'timeout' | null = null

  constructor(options: {
    readonly client: MedicalSpatialCoreClient
    readonly projectId: string
    readonly volumeRef: ArtifactRef
  }) {
    this.#client = options.client
    this.projectId = options.projectId
    this.volumeRef = { ...options.volumeRef }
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
        descriptor: this.#descriptor,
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
      this.#flipZ = desc.grid.voxelToWorld[10] >= 0
      this.#volumeData = allocateTypedArray(desc.dtype, this.#slicePixels * nz)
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
    if (data === null) return null

    if (plane === 'axial') {
      if (sliceIndex < 0 || sliceIndex >= this.#nz || this.#sliceLoaded[sliceIndex] === 0) return null
      const out = new Float32Array(this.#slicePixels)
      const base = sliceIndex * this.#slicePixels
      const slope = this.#sliceSlopes[sliceIndex]!
      const intercept = this.#sliceIntercepts[sliceIndex]!
      for (let i = 0; i < this.#slicePixels; i += 1) {
        out[i] = data[base + i]! * slope + intercept
      }
      return out
    }

    if (this.#hydratedCount === 0) return null

    if (plane === 'coronal') {
      if (sliceIndex < 0 || sliceIndex >= this.#ny) return null
      const out = new Float32Array(this.#nx * this.#nz)
      const yOffset = sliceIndex * this.#nx
      for (let v = 0; v < this.#nz; v += 1) {
        const z = this.#flipZ ? this.#nz - 1 - v : v
        const dstRow = v * this.#nx
        if (this.#sliceLoaded[z] === 0) {
          out.fill(-1000, dstRow, dstRow + this.#nx)
          continue
        }
        const srcRow = z * this.#slicePixels + yOffset
        const slope = this.#sliceSlopes[z]!
        const intercept = this.#sliceIntercepts[z]!
        for (let x = 0; x < this.#nx; x += 1) {
          out[dstRow + x] = data[srcRow + x]! * slope + intercept
        }
      }
      return out
    }

    if (sliceIndex < 0 || sliceIndex >= this.#nx) return null
    const out = new Float32Array(this.#ny * this.#nz)
    for (let v = 0; v < this.#nz; v += 1) {
      const z = this.#flipZ ? this.#nz - 1 - v : v
      const dstRow = v * this.#ny
      if (this.#sliceLoaded[z] === 0) {
        out.fill(-1000, dstRow, dstRow + this.#ny)
        continue
      }
      const sliceBase = z * this.#slicePixels + sliceIndex
      const slope = this.#sliceSlopes[z]!
      const intercept = this.#sliceIntercepts[z]!
      for (let y = 0; y < this.#ny; y += 1) {
        out[dstRow + y] = data[sliceBase + y * this.#nx]! * slope + intercept
      }
    }
    return out
  }

  #maskCacheKey(segRef: ArtifactRef, segmentId: string): string {
    return `${segRef.id}@${segRef.revision}:${segmentId}`
  }

  setSegmentMask3D(segRef: ArtifactRef, segmentId: string, mask3D: Uint8Array): void {
    this.#masks3D.set(this.#maskCacheKey(segRef, segmentId), mask3D)
    this.#maskVersion += 1
    this.#emit()
  }

  invalidateSegmentMask(segRef: ArtifactRef, segmentId: string): void {
    this.#masks3D.delete(this.#maskCacheKey(segRef, segmentId))
    this.#maskVersion += 1
    this.#emit()
  }

  getSegmentMask3D(segRef: ArtifactRef, segmentId: string): Uint8Array | null {
    return this.#masks3D.get(this.#maskCacheKey(segRef, segmentId)) ?? null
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
          const dz = zEnd - zStart
          for (let localZ = 0; localZ < dz; localZ += 1) {
            const z = zStart + localZ
            const dstOffset = z * this.#slicePixels
            if (res.encoding === 'u8-base64') {
              const srcStart = localZ * this.#slicePixels
              const slice = res.rawBytes.subarray(srcStart, srcStart + this.#slicePixels)
              full.set(slice, dstOffset)
            } else {
              const stride = res.rowStrideBytes
              const sliceOffset = localZ * this.#ny * stride
              for (let y = 0; y < this.#ny; y += 1) {
                const rowByteOffset = sliceOffset + y * stride
                const rowDst = dstOffset + y * this.#nx
                for (let x = 0; x < this.#nx; x += 1) {
                  const byteVal = res.rawBytes[rowByteOffset + (x >> 3)] ?? 0
                  full[rowDst + x] = (byteVal >> (x & 7)) & 1
                }
              }
            }
          }
        }

        if (this.#disposed || signal.aborted) return
        this.#masks3D.set(key, hasAny ? full : new Uint8Array(totalVoxels))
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
    const mask3D = this.#masks3D.get(this.#maskCacheKey(segRef, segmentId))
    if (!mask3D || this.#nz === 0) return null

    if (plane === 'axial') {
      if (sliceIndex < 0 || sliceIndex >= this.#nz) return null
      const start = sliceIndex * this.#slicePixels
      return mask3D.subarray(start, start + this.#slicePixels)
    }

    if (plane === 'coronal') {
      if (sliceIndex < 0 || sliceIndex >= this.#ny) return null
      const out = new Uint8Array(this.#nx * this.#nz)
      const yOffset = sliceIndex * this.#nx
      for (let v = 0; v < this.#nz; v += 1) {
        const z = this.#flipZ ? this.#nz - 1 - v : v
        const srcRow = z * this.#slicePixels + yOffset
        const dstRow = v * this.#nx
        for (let x = 0; x < this.#nx; x += 1) {
          out[dstRow + x] = mask3D[srcRow + x]!
        }
      }
      return out
    }

    if (sliceIndex < 0 || sliceIndex >= this.#nx) return null
    const out = new Uint8Array(this.#ny * this.#nz)
    for (let v = 0; v < this.#nz; v += 1) {
      const z = this.#flipZ ? this.#nz - 1 - v : v
      const sliceBase = z * this.#slicePixels + sliceIndex
      const dstRow = v * this.#ny
      for (let y = 0; y < this.#ny; y += 1) {
        out[dstRow + y] = mask3D[sliceBase + y * this.#nx]!
      }
    }
    return out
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
    const maxDiameterMm = Math.hypot(pMax[0] - pMin[0], pMax[1] - pMin[1], pMax[2] - pMin[2])
    return {
      voxelCount: count,
      meanHu: mean,
      stdHu: count > 1 ? Math.sqrt(m2 / count) : 0,
      maxDiameterMm: Number.isFinite(maxDiameterMm) ? maxDiameterMm : null,
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelScheduledEmit()
    this.#abortController.abort()
    this.#listeners.clear()
    this.#masks3D.clear()
    this.#inFlightMasks.clear()
    this.#volumeData = null
  }
}
