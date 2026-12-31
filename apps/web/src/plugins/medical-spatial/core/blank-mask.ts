import type { RegularGrid } from './mpr-geometry.ts'

export interface BlankNiftiMaskAsset {
  readonly bytes: Uint8Array
  readonly fileName: 'blank.nii.gz' | 'blank.nii'
  readonly compressed: boolean
}

/**
 * Generates a valid zero-filled NIfTI-2 label map matching the exact patient-LPS
 * `RegularGrid` affine. Uses gzip (`blank.nii.gz`) when `CompressionStream` is
 * available, and cleanly falls back to uncompressed `blank.nii` otherwise.
 */
export async function createBlankNiftiMaskAsset(
  grid: RegularGrid,
  signal?: AbortSignal,
): Promise<BlankNiftiMaskAsset> {
  const header = new Uint8Array(544)
  const fields = new DataView(header.buffer)
  fields.setInt32(0, 540, true)
  header.set([110, 43, 50, 0, 13, 10, 26, 10], 4) // "n+2\0\r\n\x1a\n"
  fields.setInt16(12, 2, true) // DT_UINT8
  fields.setInt16(14, 8, true) // bitpix = 8
  const dimensions = [3, ...grid.dimensionsXYZ, 1, 1, 1, 1]
  dimensions.forEach((size, idx) => {
    fields.setBigInt64(16 + 8 * idx, BigInt(size), true)
  })
  fields.setFloat64(104, 1, true) // qfac = 1
  fields.setBigInt64(168, 544n, true) // vox_offset = 544
  fields.setFloat64(176, 1, true) // scl_slope = 1
  fields.setInt32(348, 1, true) // sform_code = 1 (scanner anatomical)
  fields.setInt32(500, 2, true) // xyzt_units = 2 (mm)

  const m = grid.voxelToWorld
  for (let axis = 0; axis < 3; axis += 1) {
    const spacing = Math.hypot(m[axis]!, m[axis + 4]!, m[axis + 8]!)
    fields.setFloat64(112 + axis * 8, spacing, true)
    // Convert LPS affine to NIfTI RAS (flip X and Y rows, preserve Z)
    const sign = axis === 2 ? 1 : -1
    for (let col = 0; col < 4; col += 1) {
      const idx = axis * 4 + col
      fields.setFloat64(400 + 8 * idx, sign * m[idx]!, true)
    }
  }

  let remaining = grid.dimensionsXYZ[0] * grid.dimensionsXYZ[1] * grid.dimensionsXYZ[2]
  if (typeof CompressionStream === 'undefined') {
    const raw = new Uint8Array(544 + remaining)
    raw.set(header, 0)
    return {
      bytes: raw,
      fileName: 'blank.nii',
      compressed: false,
    }
  }

  const zeros = new Uint8Array(Math.min(remaining, 1024 * 1024))
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(header)
    },
    pull(controller) {
      if (remaining === 0) {
        controller.close()
        return
      }
      const take = Math.min(remaining, zeros.length)
      controller.enqueue(zeros.subarray(0, take))
      remaining -= take
    },
  })

  const gzip = signal
    ? stream.pipeThrough(new CompressionStream('gzip'), { signal })
    : stream.pipeThrough(new CompressionStream('gzip'))
  const buf = await new Response(gzip).arrayBuffer()
  return {
    bytes: new Uint8Array(buf),
    fileName: 'blank.nii.gz',
    compressed: true,
  }
}

/**
 * Generates a valid zero-filled gzipped NIfTI-2 label map (`blank.nii.gz`) matching
 * the exact patient-LPS `RegularGrid` affine so users can create a brand-new editable
 * segmentation layer on any volume without external dependencies.
 */
export async function createBlankNiftiMaskBytes(
  grid: RegularGrid,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const asset = await createBlankNiftiMaskAsset(grid, signal)
  return asset.bytes
}
