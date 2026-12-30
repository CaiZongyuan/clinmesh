export type MprPlane = 'axial' | 'coronal' | 'sagittal'
export type VoxelAxis = 0 | 1 | 2
export type Vec2 = readonly [number, number]
export type Vec3 = readonly [number, number, number]
export type AffineMatrix4x4 = readonly [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
]
export type VoxelDtype = 'uint8' | 'int16' | 'uint16' | 'float32'

export interface ArtifactRef {
  readonly id: string
  readonly revision: number
}

export interface RegularGrid {
  readonly dimensionsXYZ: readonly [number, number, number]
  readonly voxelToWorld: AffineMatrix4x4
  readonly dtype: VoxelDtype
}

export type ViewerToolId =
  | 'crosshair'
  | 'pan'
  | 'zoom'
  | 'window-level'
  | 'measure-distance'
  | 'brush'
  | 'erase'
  | 'contour-fill'
  | 'scissors-cut'
  | 'scissors-keep'
  | 'comment-point'

export type HangingLayoutId = '2x2' | '1+2' | 'single' | '3d'

export interface WindowLevelPreset {
  readonly id: string
  readonly labelZh: string
  readonly labelEn: string
  readonly width: number
  readonly level: number
}

export const CT_WINDOW_PRESETS: readonly WindowLevelPreset[] = [
  { id: 'lung', labelZh: '肺窗', labelEn: 'Lung', width: 1500, level: -600 },
  { id: 'mediastinum', labelZh: '纵隔窗', labelEn: 'Mediastinum', width: 350, level: 40 },
  { id: 'bone', labelZh: '骨窗', labelEn: 'Bone', width: 2000, level: 400 },
  { id: 'abdomen', labelZh: '软组织/腹部', labelEn: 'Soft Tissue', width: 400, level: 40 },
  { id: 'liver-narrow', labelZh: '肝脏精细', labelEn: 'Liver', width: 150, level: 30 },
] as const

export const SEGMENT_PALETTE_RGB: ReadonlyArray<readonly [number, number, number]> = [
  [56, 189, 248],
  [244, 114, 182],
  [52, 211, 153],
  [251, 191, 36],
  [167, 139, 250],
  [248, 113, 113],
  [45, 212, 191],
  [251, 146, 60],
] as const

export const PLANE_ACCENT_HEX: Readonly<Record<MprPlane, string>> = {
  axial: '#38bdf8',
  coronal: '#34d399',
  sagittal: '#f59e0b',
}

export const PLANE_LABELS: Readonly<Record<MprPlane, { readonly zh: string; readonly en: string }>> = {
  axial: { zh: '轴位 · Axial', en: 'Axial' },
  coronal: { zh: '冠状位 · Coronal', en: 'Coronal' },
  sagittal: { zh: '矢状位 · Sagittal', en: 'Sagittal' },
}

export interface PlaneOrientationLabels {
  readonly top: string
  readonly bottom: string
  readonly left: string
  readonly right: string
}

export interface GridAxisMapping {
  readonly lrAxis: VoxelAxis
  readonly apAxis: VoxelAxis
  readonly siAxis: VoxelAxis
  readonly isOblique: boolean
}

export interface PlaneGeometryDescriptor {
  readonly plane: MprPlane
  readonly width: number
  readonly height: number
  readonly sliceCount: number
  readonly sliceAxis: VoxelAxis
  readonly uAxis: VoxelAxis
  readonly vAxis: VoxelAxis
  readonly flipU: boolean
  readonly flipV: boolean
  readonly isOblique: boolean
  readonly spacingUMm: number
  readonly spacingVMm: number
  readonly flipZ: boolean
  readonly normalLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
  readonly orientationLabels: PlaneOrientationLabels
}

export interface ViewportDrawRect {
  readonly drawX: number
  readonly drawY: number
  readonly drawW: number
  readonly drawH: number
  readonly pxPerMmU: number
  readonly pxPerMmV: number
}

export interface ScaleBarSpec {
  readonly lengthMm: number
  readonly lengthPx: number
  readonly label: string
}

export interface PlaneObservationMapping {
  readonly originLPS: Vec3
  readonly uAxisLPS: Vec3
  readonly vAxisLPS: Vec3
  readonly normalLPS: Vec3
  readonly spacingUMm: number
  readonly spacingVMm: number
  readonly widthPx: number
  readonly heightPx: number
}

export interface DistanceMeasurementRecord {
  readonly id: string
  readonly label: string
  readonly pointALps: Vec3
  readonly pointBLps: Vec3
  readonly distanceMm: number
  readonly plane: MprPlane
  readonly sliceIndex: number
}

export function roundCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return Object.is(rounded, -0) ? 0 : rounded
}

export function parseArtifactRefString(raw: string | undefined): ArtifactRef | null {
  if (!raw) return null
  const at = raw.lastIndexOf('@')
  if (at <= 0 || at === raw.length - 1) return null
  const id = raw.slice(0, at).trim()
  const rev = Number(raw.slice(at + 1).trim())
  if (!id || !Number.isSafeInteger(rev) || rev < 1) return null
  return { id, revision: rev }
}

export function formatArtifactRef(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

export function parseHexColorRgb(hex?: string | null): readonly [number, number, number] | null {
  if (!hex) return null
  const cleaned = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return null
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ]
}

export function rgbToHex(rgb: readonly [number, number, number]): string {
  return `#${rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`
}

export function voxelToWorldLPS(grid: RegularGrid, voxel: readonly [number, number, number]): Vec3 {
  const m = grid.voxelToWorld
  const [x, y, z] = voxel
  return [
    roundCoord(m[0] * x + m[1] * y + m[2] * z + m[3]),
    roundCoord(m[4] * x + m[5] * y + m[6] * z + m[7]),
    roundCoord(m[8] * x + m[9] * y + m[10] * z + m[11]),
  ]
}

export function worldLPSToVoxel(grid: RegularGrid, world: Vec3): [number, number, number] {
  const m = grid.voxelToWorld
  const a00 = m[0]; const a01 = m[1]; const a02 = m[2]
  const a10 = m[4]; const a11 = m[5]; const a12 = m[6]
  const a20 = m[8]; const a21 = m[9]; const a22 = m[10]
  const dx = world[0] - m[3]
  const dy = world[1] - m[7]
  const dz = world[2] - m[11]

  const c00 = a11 * a22 - a12 * a21
  const c01 = -(a10 * a22 - a12 * a20)
  const c02 = a10 * a21 - a11 * a20
  const det = a00 * c00 + a01 * c01 + a02 * c02
  if (Math.abs(det) < 1e-12) {
    return [0, 0, 0]
  }
  const c10 = -(a01 * a22 - a02 * a21)
  const c11 = a00 * a22 - a02 * a20
  const c12 = -(a00 * a21 - a01 * a20)
  const c20 = a01 * a12 - a02 * a11
  const c21 = -(a00 * a12 - a02 * a10)
  const c22 = a00 * a11 - a01 * a10

  const inv = 1 / det
  return [
    roundCoord((c00 * dx + c10 * dy + c20 * dz) * inv),
    roundCoord((c01 * dx + c11 * dy + c21 * dz) * inv),
    roundCoord((c02 * dx + c12 * dy + c22 * dz) * inv),
  ]
}

function vec3Norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2])
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = vec3Norm(v)
  if (len <= 1e-12) return [0, 0, 1]
  return [roundCoord(v[0] / len), roundCoord(v[1] / len), roundCoord(v[2] / len)]
}

export function lpsDirectionToAnatomicalLabel(vectorLPS: Vec3): string {
  const [l, p, s] = vectorLPS
  const ax = Math.abs(l)
  const ay = Math.abs(p)
  const az = Math.abs(s)
  if (ax >= ay && ax >= az) return l >= 0 ? 'L' : 'R'
  if (ay >= ax && ay >= az) return p >= 0 ? 'P' : 'A'
  return s >= 0 ? 'S' : 'I'
}

export function clampVoxel(grid: RegularGrid, voxel: readonly [number, number, number]): [number, number, number] {
  const [nx, ny, nz] = grid.dimensionsXYZ
  return [
    Math.max(0, Math.min(nx - 1, Math.round(voxel[0]))),
    Math.max(0, Math.min(ny - 1, Math.round(voxel[1]))),
    Math.max(0, Math.min(nz - 1, Math.round(voxel[2]))),
  ]
}

const AXIS_PERMUTATIONS: ReadonlyArray<readonly [VoxelAxis, VoxelAxis, VoxelAxis]> = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const

const CARDINAL_COS_THRESHOLD = Math.cos((1.2 * Math.PI) / 180)

function getGridColumns(grid: RegularGrid): readonly [Vec3, Vec3, Vec3] {
  const m = grid.voxelToWorld
  return [
    [m[0], m[4], m[8]],
    [m[1], m[5], m[9]],
    [m[2], m[6], m[10]],
  ]
}

/**
 * Maps voxel axes (i=0, j=1, k=2) to dominant anatomical LPS directions
 * (Left-Right, Anterior-Posterior, Superior-Inferior) using the direction
 * cosines of `voxelToWorld`, supporting sagittal/coronal-acquired MRI and
 * oblique volumes while preserving [0, 1, 2] for standard axial CT grids.
 */
export function resolveGridAxisMapping(grid: RegularGrid): GridAxisMapping {
  const cols = getGridColumns(grid)
  const units: readonly [Vec3, Vec3, Vec3] = [
    vec3Norm(cols[0]) > 1e-12 ? normalizeVec3(cols[0]) : [1, 0, 0],
    vec3Norm(cols[1]) > 1e-12 ? normalizeVec3(cols[1]) : [0, 1, 0],
    vec3Norm(cols[2]) > 1e-12 ? normalizeVec3(cols[2]) : [0, 0, 1],
  ]

  let best: readonly [VoxelAxis, VoxelAxis, VoxelAxis] = [0, 1, 2]
  let bestScore = -1
  for (const perm of AXIS_PERMUTATIONS) {
    const score = Math.abs(units[perm[0]][0]) + Math.abs(units[perm[1]][1]) + Math.abs(units[perm[2]][2])
    if (score > bestScore + 1e-9) {
      bestScore = score
      best = perm
    }
  }

  const [lrAxis, apAxis, siAxis] = best
  const isOblique = Math.abs(units[lrAxis][0]) < CARDINAL_COS_THRESHOLD
    || Math.abs(units[apAxis][1]) < CARDINAL_COS_THRESHOLD
    || Math.abs(units[siAxis][2]) < CARDINAL_COS_THRESHOLD

  return { lrAxis, apAxis, siAxis, isOblique }
}

/**
 * Maps a voxel slice axis (0=i, 1=j, 2=k) to Medical Spatial Core's
 * grid-index plane identifier (`axial`=k, `coronal`=j, `sagittal`=i).
 */
export function corePlaneForSliceAxis(sliceAxis: VoxelAxis): MprPlane {
  if (sliceAxis === 2) return 'axial'
  if (sliceAxis === 1) return 'coronal'
  return 'sagittal'
}

export function getSliceIndexForPlane(
  voxel: readonly [number, number, number],
  plane: MprPlane,
  grid?: RegularGrid | null,
): number {
  if (grid) {
    const { lrAxis, apAxis, siAxis } = resolveGridAxisMapping(grid)
    const axis = plane === 'axial' ? siAxis : plane === 'coronal' ? apAxis : lrAxis
    return voxel[axis]
  }
  if (plane === 'axial') return voxel[2]
  if (plane === 'coronal') return voxel[1]
  return voxel[0]
}

export function withSliceIndexForPlane(
  grid: RegularGrid,
  voxel: readonly [number, number, number],
  plane: MprPlane,
  sliceIndex: number,
): [number, number, number] {
  const { lrAxis, apAxis, siAxis } = resolveGridAxisMapping(grid)
  const axis = plane === 'axial' ? siAxis : plane === 'coronal' ? apAxis : lrAxis
  const next: [number, number, number] = [voxel[0], voxel[1], voxel[2]]
  next[axis] = sliceIndex
  return clampVoxel(grid, next)
}

export function describePlaneGeometry(grid: RegularGrid, plane: MprPlane): PlaneGeometryDescriptor {
  const dims = grid.dimensionsXYZ
  const cols = getGridColumns(grid)
  const { lrAxis, apAxis, siAxis, isOblique } = resolveGridAxisMapping(grid)

  let sliceAxis: VoxelAxis
  let uAxis: VoxelAxis
  let vAxis: VoxelAxis
  let flipU: boolean
  let flipV: boolean

  if (plane === 'axial') {
    sliceAxis = siAxis
    uAxis = lrAxis
    vAxis = apAxis
    flipU = cols[uAxis][0] < 0
    flipV = cols[vAxis][1] < 0
  } else if (plane === 'coronal') {
    sliceAxis = apAxis
    uAxis = lrAxis
    vAxis = siAxis
    flipU = cols[uAxis][0] < 0
    flipV = cols[vAxis][2] >= 0
  } else {
    sliceAxis = lrAxis
    uAxis = apAxis
    vAxis = siAxis
    flipU = cols[uAxis][1] < 0
    flipV = cols[vAxis][2] >= 0
  }

  const rawU = cols[uAxis]
  const rawV = cols[vAxis]
  const rawN = cols[sliceAxis]
  const stepU: Vec3 = flipU ? [-rawU[0], -rawU[1], -rawU[2]] : rawU
  const stepV: Vec3 = flipV ? [-rawV[0], -rawV[1], -rawV[2]] : rawV
  const flipZ = cols[siAxis][2] >= 0

  return {
    plane,
    width: dims[uAxis],
    height: dims[vAxis],
    sliceCount: dims[sliceAxis],
    sliceAxis,
    uAxis,
    vAxis,
    flipU,
    flipV,
    isOblique,
    spacingUMm: Math.max(1e-6, vec3Norm(rawU)),
    spacingVMm: Math.max(1e-6, vec3Norm(rawV)),
    flipZ,
    normalLPS: normalizeVec3(rawN),
    stepULPS: [roundCoord(stepU[0]), roundCoord(stepU[1]), roundCoord(stepU[2])],
    stepVLPS: [roundCoord(stepV[0]), roundCoord(stepV[1]), roundCoord(stepV[2])],
    orientationLabels: {
      left: lpsDirectionToAnatomicalLabel([-stepU[0], -stepU[1], -stepU[2]]),
      right: lpsDirectionToAnatomicalLabel(stepU),
      top: lpsDirectionToAnatomicalLabel([-stepV[0], -stepV[1], -stepV[2]]),
      bottom: lpsDirectionToAnatomicalLabel(stepV),
    },
  }
}

export function planePixelToVoxel(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  u: number,
  v: number,
): [number, number, number] {
  const dims = grid.dimensionsXYZ
  const desc = describePlaneGeometry(grid, plane)
  const out: [number, number, number] = [0, 0, 0]
  out[desc.sliceAxis] = sliceIndex
  out[desc.uAxis] = desc.flipU ? dims[desc.uAxis] - 1 - u : u
  out[desc.vAxis] = desc.flipV ? dims[desc.vAxis] - 1 - v : v
  return out
}

export function voxelToPlanePixel(
  grid: RegularGrid,
  plane: MprPlane,
  voxel: readonly [number, number, number],
): Vec2 {
  const dims = grid.dimensionsXYZ
  const desc = describePlaneGeometry(grid, plane)
  const u = desc.flipU ? dims[desc.uAxis] - 1 - voxel[desc.uAxis] : voxel[desc.uAxis]
  const v = desc.flipV ? dims[desc.vAxis] - 1 - voxel[desc.vAxis] : voxel[desc.vAxis]
  return [u, v]
}

/**
 * Extracts a 2D plane slice (`width * height`) from a packed `[nx, ny, nz]`
 * `Uint8Array` volume following the axis mapping and flip flags in `desc`.
 */
export function extractAxisMappedPlaneUint8(
  volume3D: Uint8Array,
  grid: RegularGrid,
  desc: PlaneGeometryDescriptor,
  sliceIndex: number,
): Uint8Array | null {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const slicePixels = nx * ny
  if (volume3D.length < slicePixels * nz || sliceIndex < 0 || sliceIndex >= desc.sliceCount) {
    return null
  }
  if (desc.sliceAxis === 2 && desc.uAxis === 0 && desc.vAxis === 1 && !desc.flipU && !desc.flipV) {
    const start = sliceIndex * slicePixels
    return volume3D.subarray(start, start + slicePixels)
  }
  const imgW = desc.width
  const imgH = desc.height
  const out = new Uint8Array(imgW * imgH)
  const dims = [nx, ny, nz] as const
  const strides = [1, nx, slicePixels] as const
  const sliceOffset = sliceIndex * strides[desc.sliceAxis]
  const uDim = dims[desc.uAxis]
  const vDim = dims[desc.vAxis]
  const uStride = strides[desc.uAxis]
  const vStride = strides[desc.vAxis]
  for (let v = 0; v < imgH; v += 1) {
    const vc = desc.flipV ? vDim - 1 - v : v
    const rowBase = sliceOffset + vc * vStride
    const dstRow = v * imgW
    for (let u = 0; u < imgW; u += 1) {
      const uc = desc.flipU ? uDim - 1 - u : u
      out[dstRow + u] = volume3D[rowBase + uc * uStride]!
    }
  }
  return out
}

export function planePixelToWorldLPS(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
  u: number,
  v: number,
): Vec3 {
  const [vx, vy, vz] = planePixelToVoxel(grid, plane, sliceIndex, u, v)
  return voxelToWorldLPS(grid, [vx, vy, vz])
}

export function computePlaneObservationMapping(
  grid: RegularGrid,
  plane: MprPlane,
  sliceIndex: number,
): PlaneObservationMapping {
  const desc = describePlaneGeometry(grid, plane)
  const originLPS = planePixelToWorldLPS(grid, plane, sliceIndex, 0, 0)
  return {
    originLPS,
    uAxisLPS: normalizeVec3(desc.stepULPS),
    vAxisLPS: normalizeVec3(desc.stepVLPS),
    normalLPS: desc.normalLPS,
    spacingUMm: roundCoord(desc.spacingUMm),
    spacingVMm: roundCoord(desc.spacingVMm),
    widthPx: desc.width,
    heightPx: desc.height,
  }
}

export function computeViewportDrawRect(
  viewportW: number,
  viewportH: number,
  desc: PlaneGeometryDescriptor,
  zoom: number,
  panX: number,
  panY: number,
): ViewportDrawRect {
  const physW = Math.max(1e-6, desc.width * desc.spacingUMm)
  const physH = Math.max(1e-6, desc.height * desc.spacingVMm)
  const pad = 16
  const availW = Math.max(1, viewportW - pad * 2)
  const availH = Math.max(1, viewportH - pad * 2)
  const baseScale = Math.min(availW / physW, availH / physH)
  const clampedZoom = Math.max(0.25, Math.min(12, zoom))
  const drawW = physW * baseScale * clampedZoom
  const drawH = physH * baseScale * clampedZoom
  const drawX = (viewportW - drawW) / 2 + panX
  const drawY = (viewportH - drawH) / 2 + panY
  return {
    drawX,
    drawY,
    drawW,
    drawH,
    pxPerMmU: drawW / physW,
    pxPerMmV: drawH / physH,
  }
}

export function mapLocalPointToImagePixel(
  localX: number,
  localY: number,
  rect: ViewportDrawRect,
  desc: PlaneGeometryDescriptor,
): Vec2 {
  const normU = (localX - rect.drawX) / Math.max(1e-6, rect.drawW)
  const normV = (localY - rect.drawY) / Math.max(1e-6, rect.drawH)
  return [
    Math.max(0, Math.min(desc.width - 1, normU * desc.width)),
    Math.max(0, Math.min(desc.height - 1, normV * desc.height)),
  ]
}

export function mapImagePixelToLocalPoint(
  pixel: Vec2,
  rect: ViewportDrawRect,
  desc: PlaneGeometryDescriptor,
): Vec2 {
  return [
    rect.drawX + ((pixel[0] + 0.5) / Math.max(1, desc.width)) * rect.drawW,
    rect.drawY + ((pixel[1] + 0.5) / Math.max(1, desc.height)) * rect.drawH,
  ]
}

export function computePhysicalScaleBar(pxPerMm: number): ScaleBarSpec {
  const candidatesMm = [5, 10, 20, 50, 100, 200]
  let chosen = 50
  for (const mm of candidatesMm) {
    const px = mm * pxPerMm
    if (px >= 48 && px <= 130) {
      chosen = mm
      break
    }
    if (px < 48) chosen = mm
  }
  const lengthPx = Math.max(24, Math.round(chosen * pxPerMm))
  const label = chosen >= 10 && chosen % 10 === 0 ? `${chosen / 10} cm` : `${chosen} mm`
  return { lengthMm: chosen, lengthPx, label }
}

export function computeDistance3DLPSMm(pointA: Vec3, pointB: Vec3): number {
  return Math.hypot(pointB[0] - pointA[0], pointB[1] - pointA[1], pointB[2] - pointA[2])
}

export function rasterizeStrokeSegmentPreviewMm(
  mask: Uint8Array,
  desc: PlaneGeometryDescriptor,
  a: Vec2,
  b: Vec2,
  radiusMm: number,
  value: 1 | 2 = 1,
): void {
  const rx = Math.max(0.5, radiusMm / desc.spacingUMm)
  const ry = Math.max(0.5, radiusMm / desc.spacingVMm)
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * 2))
  for (let s = 0; s <= steps; s += 1) {
    const t = steps === 0 ? 0 : s / steps
    const cx = a[0] + (b[0] - a[0]) * t
    const cy = a[1] + (b[1] - a[1]) * t
    const minX = Math.max(0, Math.floor(cx - rx))
    const maxX = Math.min(desc.width - 1, Math.ceil(cx + rx))
    const minY = Math.max(0, Math.floor(cy - ry))
    const maxY = Math.min(desc.height - 1, Math.ceil(cy + ry))
    for (let y = minY; y <= maxY; y += 1) {
      const dy = (y - cy) / ry
      const dy2 = dy * dy
      if (dy2 > 1) continue
      const row = y * desc.width
      for (let x = minX; x <= maxX; x += 1) {
        const dx = (x - cx) / rx
        if (dx * dx + dy2 <= 1) {
          mask[row + x] = value
        }
      }
    }
  }
}

export function isHuStudy(intensityUnit?: string | null, modality?: string | null): boolean {
  if (intensityUnit && intensityUnit.trim().length > 0) {
    return intensityUnit.trim().toUpperCase() === 'HU'
  }
  return (modality ?? 'CT').trim().toUpperCase() === 'CT'
}

export function formatIntensityReadout(value: number, intensityUnit?: string | null, modality?: string | null): string {
  if (isHuStudy(intensityUnit, modality)) {
    return `${Math.round(value)} HU`
  }
  return Math.abs(value) < 10 ? value.toFixed(2) : String(Math.round(value))
}

export function getWindowPresetsForStudy(options: {
  readonly modality?: string | null | undefined
  readonly intensityUnit?: string | null | undefined
  readonly recommendedWidth?: number | null | undefined
  readonly recommendedLevel?: number | null | undefined
}): readonly WindowLevelPreset[] {
  if (isHuStudy(options.intensityUnit, options.modality)) {
    return CT_WINDOW_PRESETS
  }
  const w = options.recommendedWidth && options.recommendedWidth > 0 ? options.recommendedWidth : 1000
  const l = options.recommendedLevel ?? 500
  return [
    { id: 'auto', labelZh: '自动窗', labelEn: 'Auto', width: Math.round(w), level: Math.round(l) },
    { id: 'high-contrast', labelZh: '高对比', labelEn: 'High Contrast', width: Math.max(1, Math.round(w * 0.65)), level: Math.round(l) },
    { id: 'wide', labelZh: '宽动态', labelEn: 'Wide', width: Math.round(w * 1.6), level: Math.round(l) },
  ]
}
