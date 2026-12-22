import type { ImagingSeriesView } from '@clinmesh/contracts/imaging'
import { assembleFrame } from '@clinmesh/core/imaging-display'
import type { ImagingEngineProps } from './imaging-engines.ts'

export type StackSeries = Extract<ImagingSeriesView, { kind: 'frame-stack' }>
export type StackProps = ImagingEngineProps<StackSeries, { frameIndex: number; blockIndex: number }>
export type Plane = 'axial' | 'coronal' | 'sagittal'
type Triple = [number, number, number]
export interface CtStack {
  slice(plane: Plane, index: number): { pixels: Int16Array; width: number; height: number; aspect: number }
  mountSurface(host: HTMLElement): {
    display(threshold: number): number
    orbit(azimuth: number, elevation: number, zoom: number): void
    resize(): void
    dispose(): void
  }
}
interface ImagingSdk {
  createCtStack(hu: Int16Array, dimensions: Triple, spacing: Triple): CtStack
}

// The SDK is installed locally and downloaded only when the user opens spatial viewing.
export const [loadSdk] = Object.values(import.meta.glob<ImagingSdk>('../../../.medical-spatial/ct-stack.js'))
export const spatialInstalled = Boolean(loadSdk)

export function stackGeometry(series: StackSeries): { dimensions: Triple; spacing: Triple } | undefined {
  const { frames } = series
  if (!series.spatialPreview) return
  if (
    series.modality !== 'CT' ||
    series.valueUnit !== 'hu' ||
    series.pixelFormat !== 'int16' ||
    frames.length < 2
  )
    return
  const { columns, rows, positionMm: first, pixelSpacingMm: spacing } = frames[0]!
  const last = frames.at(-1)!.positionMm
  if (!spacing || first === undefined || last === undefined || first <= last) return
  if (columns * rows * frames.length * 2 > 256 * 1024 * 1024) return
  const step = (first - last) / (frames.length - 1)
  for (const [i, frame] of frames.entries()) {
    if (frame.columns !== columns || frame.rows !== rows || !frame.pixelSpacingMm) return
    if (frame.pixelSpacingMm.some((value, axis) => Math.abs(value - spacing[axis]!) > 0.0001)) return
    if (
      frame.positionMm === undefined ||
      Math.abs(first - frame.positionMm - i * step) > Math.min(0.01, step / 4)
    )
      return
    let nextRow = 0
    for (const block of frame.blocks) {
      if (block.rowStart !== nextRow || block.length !== block.rowCount * columns * 2) return
      nextRow += block.rowCount
    }
    if (nextRow !== rows) return
  }
  return { dimensions: [columns, rows, frames.length], spacing: [spacing[1], spacing[0], step] }
}

export async function readStack(
  series: StackSeries,
  loadBlock: StackProps['loadBlock'],
  signal: AbortSignal,
  progress: (count: number) => void,
) {
  const grid = stackGeometry(series)
  if (!grid || !loadSdk) throw new Error('CT preview unavailable')
  const { createCtStack } = await loadSdk()
  signal.throwIfAborted()
  const [nx, ny, nz] = grid.dimensions
  const hu = new Int16Array(nx * ny * nz)
  let next = 0
  let done = 0
  async function readFrames() {
    while (next < nz) {
      const frameIndex = next++
      const frame = series.frames[frameIndex]!
      const blocks = []
      for (let blockIndex = 0; blockIndex < frame.blocks.length; blockIndex++) {
        signal.throwIfAborted()
        blocks.push(await loadBlock({ frameIndex, blockIndex }, signal))
      }
      signal.throwIfAborted()
      hu.set(assembleFrame(frame, blocks, 'int16'), frameIndex * nx * ny)
      progress(++done)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, nz) }, readFrames))
  signal.throwIfAborted()
  return createCtStack(hu, grid.dimensions, grid.spacing)
}
