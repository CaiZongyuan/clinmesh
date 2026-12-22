import dcmjs from 'dcmjs'
import { z } from 'zod'

dcmjs.log.disableAll(false)
for (const logger of Object.values(dcmjs.log.getLoggers())) logger.disableAll(false)

const maxBytes = 256 * 1024 * 1024
const uid = z
  .string()
  .max(64)
  .regex(/^\d+(?:\.\d+)+$/)
const side = z.number().int().min(2).max(4096)
const scalar = z.number()
const spacing = z.number().positive()
const sliceSchema = z.object({
  StudyInstanceUID: uid,
  SeriesInstanceUID: uid,
  FrameOfReferenceUID: uid,
  SOPInstanceUID: uid,
  SOPClassUID: z.literal('1.2.840.10008.5.1.4.1.1.2'),
  Modality: z.literal('CT'),
  BurnedInAnnotation: z.literal('NO').optional(),
  PhotometricInterpretation: z.literal('MONOCHROME2'),
  SamplesPerPixel: z.literal(1),
  NumberOfFrames: z.literal(1).optional(),
  Rows: side,
  Columns: side,
  ImagePositionPatient: z.tuple([scalar, scalar, scalar]),
  ImageOrientationPatient: z.tuple([scalar, scalar, scalar, scalar, scalar, scalar]),
  PixelSpacing: z.tuple([spacing, spacing]),
  BitsAllocated: z.literal(16),
  BitsStored: z.number().int().min(1).max(16),
  HighBit: z.number().int(),
  PixelRepresentation: z.union([z.literal(0), z.literal(1)]),
  RescaleType: z.literal('HU').optional(),
  RescaleSlope: z.number().positive(),
  RescaleIntercept: scalar,
  PixelPaddingValue: z.number().int().optional(),
  PixelPaddingRangeLimit: z.never().optional(),
  PixelData: z.tuple([z.instanceof(ArrayBuffer)]),
})

function near(a: number, b: number) {
  return Math.abs(a - b) < 1e-3
}

function readSlice(bytes: ArrayBuffer) {
  const { DicomMessage, DicomMetaDictionary } = dcmjs.data
  // 先解析 Part 10 文件头，避免 dcmjs 自动解压数据集。
  const headerEnd = 144 + new DataView(bytes).getUint32(140, true)
  if (headerEnd >= bytes.byteLength) throw new Error()
  const header = DicomMessage.readFile(bytes.slice(0, headerEnd))
  const syntax = DicomMetaDictionary.naturalizeDataset(header.meta).TransferSyntaxUID
  if (syntax !== '1.2.840.10008.1.2' && syntax !== '1.2.840.10008.1.2.1') throw new Error()
  const slice = sliceSchema.parse(DicomMetaDictionary.naturalizeDataset(DicomMessage.readFile(bytes).dict))
  const { Rows: rows, Columns: columns, BitsStored: bits, ImageOrientationPatient: orientation } = slice
  const axes = [Math.sign(orientation[0]), 0, 0, 0, Math.sign(orientation[4]), 0]
  if (!axes[0] || !axes[4] || orientation.some((value, i) => !near(value, axes[i]!))) throw new Error()
  const view = new DataView(slice.PixelData[0])
  if (slice.HighBit !== bits - 1 || view.byteLength !== rows * columns * 2) throw new Error()

  const pixels = new Int16Array(rows * columns)
  const signed = slice.PixelRepresentation === 1
  const mask = (1 << bits) - 1
  let padding = slice.PixelPaddingValue
  if (signed && padding !== undefined && padding > 32767) padding -= 65536
  for (let y = 0; y < rows; y += 1) {
    const row = orientation[4] < 0 ? rows - 1 - y : y
    for (let x = 0; x < columns; x += 1) {
      const column = orientation[0] < 0 ? columns - 1 - x : x
      const raw = view.getUint16(2 * (row * columns + column), true) & mask
      const stored = signed && raw >= 1 << (bits - 1) ? raw - mask - 1 : raw
      const hu = Math.round(stored * slice.RescaleSlope + slice.RescaleIntercept)
      pixels[y * columns + x] = stored === padding ? -1024 : Math.max(-1024, Math.min(3071, hu))
    }
  }
  const [x, y, position] = slice.ImagePositionPatient
  const series = [slice.StudyInstanceUID, slice.SeriesInstanceUID, slice.FrameOfReferenceUID].join('/')
  const grid = [columns, rows, x, y, ...orientation, ...slice.PixelSpacing]
  return {
    pixels,
    position,
    series,
    grid,
    instance: slice.SOPInstanceUID,
    columns,
    rows,
    spacing: slice.PixelSpacing,
  }
}

export async function importCtFiles(
  files: File[],
  signal: AbortSignal,
): Promise<{
  pixels: Int16Array
  dimensions: [number, number, number]
  spacing: [number, number, number]
}> {
  signal.throwIfAborted()
  if (files.length < 2 || files.reduce((total, file) => total + file.size, 0) > maxBytes) {
    throw new Error('请选择至少两张 CT 切片，总大小不超过 256 MiB。')
  }
  const slices: ReturnType<typeof readSlice>[] = []
  const instances = new Set<string>()
  for (const file of files) {
    let slice
    try {
      const bytes = await file.arrayBuffer()
      signal.throwIfAborted()
      slice = readSlice(bytes)
    } catch {
      signal.throwIfAborted()
      throw new Error('请使用未压缩的单帧轴位 DICOM CT 切片，并检查文件是否完整。')
    }
    const first = slices[0] ?? slice
    if (
      instances.has(slice.instance) ||
      slice.series !== first.series ||
      slice.grid.some((value, i) => !near(value, first.grid[i]!))
    ) {
      throw new Error('请选择同一序列中尺寸、方向与像素间距一致的切片，避免重复。')
    }
    instances.add(slice.instance)
    slices.push(slice)
  }
  slices.sort((a, b) => b.position - a.position)
  const {
    columns,
    rows,
    spacing: [dy, dx],
    position,
  } = slices[0]!
  const dz = (position - slices.at(-1)!.position) / (slices.length - 1)
  if (
    dz <= 0 ||
    slices.some(
      (slice, i) =>
        !near(slice.position, position - i * dz) || (i > 0 && slice.position >= slices[i - 1]!.position),
    )
  ) {
    throw new Error('切片位置重复或层间距不均匀，请检查所选序列。')
  }
  const pixels = new Int16Array(columns * rows * slices.length)
  slices.forEach((slice, i) => pixels.set(slice.pixels, i * columns * rows))
  return { pixels, dimensions: [columns, rows, slices.length], spacing: [dx, dy, dz] }
}
