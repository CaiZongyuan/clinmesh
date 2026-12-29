import type { RegularGrid } from './mpr-geometry.ts'

/**
 * Generates a valid zero-filled gzipped NIfTI-2 label map (`blank.nii.gz`) matching
 * the exact patient-LPS `RegularGrid` affine so users can create a brand-new editable
 * segmentation layer on any volume without external dependencies.
 */
export async function createBlankNiftiMaskBytes(
  grid: RegularGrid,
  signal?: AbortSignal,
): Promise<Uint8Array> {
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
    return raw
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
  return new Uint8Array(buf)
}

/**
 * Generates a small valid synthetic NIfTI-1 CT volume (for browser E2E or offline testing)
 * with realistic HU intensities (background -1000 HU, chest phantom +50 HU, nodule -100 HU).
 */
export function createSyntheticNifti1VolumeBytes(
  nx = 16,
  ny = 16,
  nz = 12,
): Uint8Array {
  const voxOffset = 352
  const voxelCount = nx * ny * nz
  const totalBytes = voxOffset + voxelCount * 2
  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer)

  view.setInt32(0, 348, true) // sizeof_hdr
  // dim[0..7] at offset 40 (int16)
  view.setInt16(40, 3, true)
  view.setInt16(42, nx, true)
  view.setInt16(44, ny, true)
  view.setInt16(46, nz, true)
  view.setInt16(48, 1, true)
  // datatype = INT16 (4), bitpix = 16
  view.setInt16(70, 4, true)
  view.setInt16(72, 16, true)
  // pixdim[0..3] at offset 76 (float32)
  view.setFloat32(76, 1, true)
  view.setFloat32(80, 1.0, true)
  view.setFloat32(84, 1.0, true)
  view.setFloat32(88, 1.5, true)
  // vox_offset = 352
  view.setFloat32(108, voxOffset, true)
  // scl_slope = 1, scl_inter = 0
  view.setFloat32(112, 1, true)
  view.setFloat32(116, 0, true)
  // xyzt_units = 2 (mm)
  out[123] = 2
  // sform_code = 1 (scanner anatomical)
  view.setInt16(254, 1, true)
  // srow_x, srow_y, srow_z (RAS) at offsets 280, 296, 312
  view.setFloat32(280, -1, true); view.setFloat32(292, nx / 2, true)
  view.setFloat32(300, -1, true); view.setFloat32(308, ny / 2, true)
  view.setFloat32(320, 1.5, true); view.setFloat32(324, -(nz * 1.5) / 2, true)
  // magic "n+1\0" at 344
  out.set([0x6e, 0x2b, 0x31, 0x00], 344)

  const cx = nx / 2
  const cy = ny / 2
  const cz = nz / 2
  let ptr = voxOffset
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const dist = Math.hypot(x - cx, y - cy, (z - cz) * 1.2)
        const hu = dist < 3.5 ? 60 : dist < 6.5 ? -550 : -1000
        view.setInt16(ptr, hu, true)
        ptr += 2
      }
    }
  }
  return out
}
