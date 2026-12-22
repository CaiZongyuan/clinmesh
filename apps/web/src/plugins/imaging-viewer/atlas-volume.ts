import type { LiverAtlasCase } from '@clinmesh/contracts/imaging'
import { apiGetBinary } from '../../shell/api-transport.ts'

export const structures = [
  { bit: 1, name: '肝脏', en: 'Liver', rgb: [211, 114, 81] },
  { bit: 2, name: '门静脉', en: 'Portal vein', rgb: [173, 125, 255] },
  { bit: 4, name: '肝静脉', en: 'Hepatic vein', rgb: [74, 166, 255] },
  { bit: 8, name: '肿瘤', en: 'Tumor', rgb: [255, 202, 64] },
] as const

export type Point = [number, number, number]
interface Mesh {
  vertices: Float32Array
  normals: Float32Array
  indices: Uint32Array
}
export interface Surface {
  setSurfaces(
    meshes: Array<
      Mesh & {
        segmentNumber: number
        colorRgb: readonly number[]
        label: string
        opacity: number
        boundsLPS: { minLPS: Point; maxLPS: Point }
      }
    >,
  ): void
  setSegmentAppearance(id: number, patch: { visible: boolean }): void
  setCameraOrbit(a: number, e: number, zoom: number): void
  isWebGL2Active: boolean
  resize(): void
  dispose(): void
}
interface SurfaceModule {
  Surface3DViewport: new (host: HTMLElement, local: boolean) => Surface
  parseMsbgBinarySurface(payload: Uint8Array): Mesh
}
const [loadSurface] = Object.values(
  import.meta.glob<SurfaceModule>('../../../.medical-spatial/surface-viewport.js'),
)
export const atlasAvailable = Boolean(loadSurface)

export async function readAtlas(entry: LiverAtlasCase, signal: AbortSignal) {
  if (!loadSurface) throw new Error('SDK unavailable')
  const [sdk, compressed] = await Promise.all([
    loadSurface(),
    apiGetBinary('/api/sim/v1/liver-atlas/' + entry.id, signal),
  ])
  const digest = await crypto.subtle.digest('SHA-256', compressed.slice().buffer)
  if (Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('') !== entry.sha256)
    throw new Error('Invalid teaching case')
  const stream = new Blob([compressed.slice()]).stream().pipeThrough(new DecompressionStream('gzip'))
  const bytes = await new Response(stream).arrayBuffer()
  signal.throwIfAborted()
  const lengths = new DataView(bytes)
  let start = 24
  const parts = Array.from({ length: 6 }, (_, i) => {
    const length = lengths.getUint32(i * 4, true)
    const part = new Uint8Array(bytes, start, length)
    start += length
    return part
  })
  const [depth, height, width] = entry.shape
  const size = width * height
  const labels = parts[1]!
  if (start !== bytes.byteLength || labels.length !== size * depth)
    throw new Error('Invalid atlas dimensions')
  const tiles = await createImageBitmap(new Blob([parts[0]!.slice()], { type: 'image/webp' }))
  const pixels = new Uint8Array(labels.length)
  const counts = [0, 0, 0, 0]
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  try {
    if (tiles.width !== entry.cols * width || tiles.height !== Math.ceil(depth / entry.cols) * height)
      throw new Error('Incorrect image layout')
    for (let z = 0; z < depth; z++) {
      signal.throwIfAborted()
      ctx.drawImage(
        tiles,
        (z % entry.cols) * width,
        Math.floor(z / entry.cols) * height,
        width,
        height,
        0,
        0,
        width,
        height,
      )
      const data = ctx.getImageData(0, 0, width, height).data
      for (let i = 0; i < size; i++) {
        pixels[z * size + i] = data[4 * i]!
        const tag = labels[z * size + i]!
        if (tag) for (let j = 0; j < 4; j++) if (tag & (1 << j)) counts[j] = counts[j]! + 1
      }
      if (z % 20 === 19) await new Promise((resolve) => setTimeout(resolve, 0))
    }
  } finally {
    tiles.close()
  }
  const [sx, sy, sz] = entry.spacing
  const boundsLPS: { minLPS: Point; maxLPS: Point } = {
    minLPS: [0, 0, 0],
    maxLPS: [sx * width, sy * height, sz * depth],
  }
  const meshes = structures.flatMap((layer, index) => {
    const part = parts[index + 2]!
    if (!part.length) return []
    return [
      {
        ...sdk.parseMsbgBinarySurface(part),
        segmentNumber: layer.bit,
        label: layer.en,
        colorRgb: layer.rgb,
        opacity: index === 0 ? 0.23 : 1,
        boundsLPS,
      },
    ]
  })
  return { entry, pixels, labels, sdk, meshes, volumes: counts.map((n) => (n * sx * sy * sz) / 1000) }
}
export type AtlasVolume = Awaited<ReturnType<typeof readAtlas>>
