/**
 * Pure local ISO/IEC 18004 Byte-mode QR code matrix generator (Versions 1–40, EC Level L).
 * Zero external dependencies, supporting up to 2,953 UTF-8 bytes per QR code.
 */

interface QrVersionSpec {
  readonly ecCodewordsPerBlock: number
  readonly group1Blocks: number
  readonly group1DataCodewords: number
  readonly group2Blocks: number
  readonly group2DataCodewords: number
  readonly alignmentCenters: readonly number[]
}

// ISO/IEC 18004 Table 9 (Error Correction Level L) + Table E.1 (Alignment Pattern Centers)
const QR_VERSION_SPECS: readonly QrVersionSpec[] = [
  // V1–V5
  { ecCodewordsPerBlock: 7, group1Blocks: 1, group1DataCodewords: 19, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [] },
  { ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 34, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18] },
  { ecCodewordsPerBlock: 15, group1Blocks: 1, group1DataCodewords: 55, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22] },
  { ecCodewordsPerBlock: 20, group1Blocks: 1, group1DataCodewords: 80, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26] },
  { ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 108, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30] },
  // V6–V10
  { ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34] },
  { ecCodewordsPerBlock: 20, group1Blocks: 2, group1DataCodewords: 78, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38] },
  { ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 97, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 24, 42] },
  { ecCodewordsPerBlock: 30, group1Blocks: 2, group1DataCodewords: 116, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26, 46] },
  { ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 2, group2DataCodewords: 69, alignmentCenters: [6, 28, 50] },
  // V11–V15
  { ecCodewordsPerBlock: 20, group1Blocks: 4, group1DataCodewords: 81, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30, 54] },
  { ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 92, group2Blocks: 2, group2DataCodewords: 93, alignmentCenters: [6, 32, 58] },
  { ecCodewordsPerBlock: 26, group1Blocks: 4, group1DataCodewords: 107, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34, 62] },
  { ecCodewordsPerBlock: 30, group1Blocks: 3, group1DataCodewords: 115, group2Blocks: 1, group2DataCodewords: 116, alignmentCenters: [6, 26, 46, 66] },
  { ecCodewordsPerBlock: 22, group1Blocks: 5, group1DataCodewords: 87, group2Blocks: 1, group2DataCodewords: 88, alignmentCenters: [6, 26, 48, 70] },
  // V16–V20
  { ecCodewordsPerBlock: 24, group1Blocks: 5, group1DataCodewords: 98, group2Blocks: 1, group2DataCodewords: 99, alignmentCenters: [6, 26, 50, 74] },
  { ecCodewordsPerBlock: 28, group1Blocks: 1, group1DataCodewords: 107, group2Blocks: 5, group2DataCodewords: 108, alignmentCenters: [6, 30, 54, 78] },
  { ecCodewordsPerBlock: 30, group1Blocks: 5, group1DataCodewords: 120, group2Blocks: 1, group2DataCodewords: 121, alignmentCenters: [6, 30, 56, 82] },
  { ecCodewordsPerBlock: 28, group1Blocks: 3, group1DataCodewords: 113, group2Blocks: 4, group2DataCodewords: 114, alignmentCenters: [6, 30, 58, 86] },
  { ecCodewordsPerBlock: 28, group1Blocks: 3, group1DataCodewords: 107, group2Blocks: 5, group2DataCodewords: 108, alignmentCenters: [6, 34, 62, 90] },
  // V21–V25
  { ecCodewordsPerBlock: 28, group1Blocks: 4, group1DataCodewords: 116, group2Blocks: 4, group2DataCodewords: 117, alignmentCenters: [6, 28, 50, 72, 94] },
  { ecCodewordsPerBlock: 28, group1Blocks: 2, group1DataCodewords: 111, group2Blocks: 7, group2DataCodewords: 112, alignmentCenters: [6, 26, 50, 74, 98] },
  { ecCodewordsPerBlock: 30, group1Blocks: 4, group1DataCodewords: 121, group2Blocks: 5, group2DataCodewords: 122, alignmentCenters: [6, 30, 54, 78, 102] },
  { ecCodewordsPerBlock: 30, group1Blocks: 6, group1DataCodewords: 117, group2Blocks: 4, group2DataCodewords: 118, alignmentCenters: [6, 28, 54, 80, 106] },
  { ecCodewordsPerBlock: 26, group1Blocks: 8, group1DataCodewords: 106, group2Blocks: 4, group2DataCodewords: 107, alignmentCenters: [6, 32, 58, 84, 110] },
  // V26–V30
  { ecCodewordsPerBlock: 28, group1Blocks: 10, group1DataCodewords: 114, group2Blocks: 2, group2DataCodewords: 115, alignmentCenters: [6, 30, 58, 86, 114] },
  { ecCodewordsPerBlock: 30, group1Blocks: 8, group1DataCodewords: 122, group2Blocks: 4, group2DataCodewords: 123, alignmentCenters: [6, 34, 62, 90, 118] },
  { ecCodewordsPerBlock: 30, group1Blocks: 3, group1DataCodewords: 117, group2Blocks: 10, group2DataCodewords: 118, alignmentCenters: [6, 26, 50, 74, 98, 122] },
  { ecCodewordsPerBlock: 30, group1Blocks: 7, group1DataCodewords: 116, group2Blocks: 7, group2DataCodewords: 117, alignmentCenters: [6, 30, 54, 78, 102, 126] },
  { ecCodewordsPerBlock: 30, group1Blocks: 5, group1DataCodewords: 115, group2Blocks: 10, group2DataCodewords: 116, alignmentCenters: [6, 26, 52, 78, 104, 130] },
  // V31–V35
  { ecCodewordsPerBlock: 30, group1Blocks: 13, group1DataCodewords: 115, group2Blocks: 3, group2DataCodewords: 116, alignmentCenters: [6, 30, 56, 82, 108, 134] },
  { ecCodewordsPerBlock: 30, group1Blocks: 17, group1DataCodewords: 115, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34, 60, 86, 112, 138] },
  { ecCodewordsPerBlock: 30, group1Blocks: 17, group1DataCodewords: 115, group2Blocks: 1, group2DataCodewords: 116, alignmentCenters: [6, 30, 58, 86, 114, 142] },
  { ecCodewordsPerBlock: 30, group1Blocks: 13, group1DataCodewords: 115, group2Blocks: 6, group2DataCodewords: 116, alignmentCenters: [6, 34, 62, 90, 118, 146] },
  { ecCodewordsPerBlock: 30, group1Blocks: 12, group1DataCodewords: 121, group2Blocks: 7, group2DataCodewords: 122, alignmentCenters: [6, 30, 54, 78, 102, 126, 150] },
  // V36–V40
  { ecCodewordsPerBlock: 30, group1Blocks: 6, group1DataCodewords: 121, group2Blocks: 14, group2DataCodewords: 122, alignmentCenters: [6, 24, 50, 76, 102, 128, 154] },
  { ecCodewordsPerBlock: 30, group1Blocks: 17, group1DataCodewords: 122, group2Blocks: 4, group2DataCodewords: 123, alignmentCenters: [6, 28, 54, 80, 106, 132, 158] },
  { ecCodewordsPerBlock: 30, group1Blocks: 4, group1DataCodewords: 122, group2Blocks: 18, group2DataCodewords: 123, alignmentCenters: [6, 32, 58, 84, 110, 136, 162] },
  { ecCodewordsPerBlock: 30, group1Blocks: 20, group1DataCodewords: 117, group2Blocks: 4, group2DataCodewords: 118, alignmentCenters: [6, 26, 54, 82, 110, 138, 166] },
  { ecCodewordsPerBlock: 30, group1Blocks: 19, group1DataCodewords: 118, group2Blocks: 6, group2DataCodewords: 119, alignmentCenters: [6, 30, 58, 86, 114, 142, 170] },
]

function totalDataCodewords(spec: QrVersionSpec): number {
  return spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords
}

function byteCapacity(version: number, spec: QrVersionSpec): number {
  const headerBits = version <= 9 ? 4 + 8 : 4 + 16
  return Math.floor((totalDataCodewords(spec) * 8 - headerBits) / 8)
}

function selectVersion(byteLength: number): number | undefined {
  for (let index = 0; index < QR_VERSION_SPECS.length; index += 1) {
    const version = index + 1
    if (byteLength <= byteCapacity(version, QR_VERSION_SPECS[index]!)) {
      return version
    }
  }
  return undefined
}

function gfMultiply(left: number, right: number): number {
  let product = 0
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d)
    if ((right >>> bit) & 1) product ^= left
  }
  return product
}

const generatorCache = new Map<number, number[]>()

function rsGenerator(degree: number): number[] {
  const cached = generatorCache.get(degree)
  if (cached !== undefined) return cached
  let polynomial = [1]
  let root = 1
  for (let power = 0; power < degree; power += 1) {
    polynomial = [...polynomial, 0].map((value, index) => value ^ gfMultiply(polynomial[index - 1] ?? 0, root))
    root = gfMultiply(root, 2)
  }
  generatorCache.set(degree, polynomial)
  return polynomial
}

function computeRsRemainder(data: readonly number[], ecLength: number): number[] {
  const generator = rsGenerator(ecLength)
  const result = Array<number>(ecLength).fill(0)
  for (const byte of data) {
    const factor = byte ^ result.shift()!
    result.push(0)
    for (let index = 0; index < ecLength; index += 1) {
      result[index] = result[index]! ^ gfMultiply(generator[index + 1]!, factor)
    }
  }
  return result
}

function encodeDataCodewords(bytes: Uint8Array, version: number, totalData: number): number[] {
  const bits: number[] = []
  const pushBits = (value: number, length: number) => {
    for (let shift = length - 1; shift >= 0; shift -= 1) {
      bits.push((value >>> shift) & 1)
    }
  }

  // Byte mode indicator (0100) + character count indicator (8 or 16 bits)
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) {
    pushBits(byte, 8)
  }

  const maxBits = totalData * 8
  const terminatorLength = Math.min(4, maxBits - bits.length)
  pushBits(0, terminatorLength)
  while (bits.length % 8 !== 0) {
    bits.push(0)
  }

  const codewords: number[] = []
  for (let offset = 0; offset < bits.length; offset += 8) {
    let byte = 0
    for (let bit = 0; bit < 8; bit += 1) {
      byte = (byte << 1) | bits[offset + bit]!
    }
    codewords.push(byte)
  }

  for (let padIndex = 0; codewords.length < totalData; padIndex += 1) {
    codewords.push(padIndex % 2 === 0 ? 0xec : 0x11)
  }
  return codewords
}

function interleaveCodewords(dataCodewords: readonly number[], spec: QrVersionSpec): number[] {
  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let offset = 0

  for (let block = 0; block < spec.group1Blocks; block += 1) {
    const slice = dataCodewords.slice(offset, offset + spec.group1DataCodewords)
    offset += spec.group1DataCodewords
    dataBlocks.push(slice)
    ecBlocks.push(computeRsRemainder(slice, spec.ecCodewordsPerBlock))
  }
  for (let block = 0; block < spec.group2Blocks; block += 1) {
    const slice = dataCodewords.slice(offset, offset + spec.group2DataCodewords)
    offset += spec.group2DataCodewords
    dataBlocks.push(slice)
    ecBlocks.push(computeRsRemainder(slice, spec.ecCodewordsPerBlock))
  }

  const result: number[] = []
  const maxDataLength = Math.max(spec.group1DataCodewords, spec.group2DataCodewords)
  for (let column = 0; column < maxDataLength; column += 1) {
    for (const block of dataBlocks) {
      if (column < block.length) result.push(block[column]!)
    }
  }
  for (let column = 0; column < spec.ecCodewordsPerBlock; column += 1) {
    for (const block of ecBlocks) {
      result.push(block[column]!)
    }
  }
  return result
}

function bchFormatBits(mask: number): number {
  // Error correction level L = 01
  const data = (0b01 << 3) | mask
  let remainder = data << 10
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((remainder >>> bit) & 1) {
      remainder ^= 0x537 << (bit - 10)
    }
  }
  return ((data << 10) | remainder) ^ 0x5412
}

function bchVersionBits(version: number): number {
  let remainder = version << 12
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((remainder >>> bit) & 1) {
      remainder ^= 0x1f25 << (bit - 12)
    }
  }
  return (version << 12) | remainder
}

const MASK_PREDICATES: ReadonlyArray<(row: number, column: number) => boolean> = [
  (row, col) => (row + col) % 2 === 0,
  (row) => row % 2 === 0,
  (_row, col) => col % 3 === 0,
  (row, col) => (row + col) % 3 === 0,
  (row, col) => (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0,
  (row, col) => ((row * col) % 2) + ((row * col) % 3) === 0,
  (row, col) => (((row * col) % 2) + ((row * col) % 3)) % 2 === 0,
  (row, col) => (((row + col) % 2) + ((row * col) % 3)) % 2 === 0,
]

function penaltyScore(matrix: readonly (readonly number[])[]): number {
  const size = matrix.length
  let penalty = 0

  // Rule 1: 5+ consecutive same-colored modules in rows and columns
  for (let row = 0; row < size; row += 1) {
    let runColor = matrix[row]![0]!
    let runLength = 1
    for (let col = 1; col < size; col += 1) {
      const cell = matrix[row]![col]!
      if (cell === runColor) {
        runLength += 1
      } else {
        if (runLength >= 5) penalty += 3 + (runLength - 5)
        runColor = cell
        runLength = 1
      }
    }
    if (runLength >= 5) penalty += 3 + (runLength - 5)
  }
  for (let col = 0; col < size; col += 1) {
    let runColor = matrix[0]![col]!
    let runLength = 1
    for (let row = 1; row < size; row += 1) {
      const cell = matrix[row]![col]!
      if (cell === runColor) {
        runLength += 1
      } else {
        if (runLength >= 5) penalty += 3 + (runLength - 5)
        runColor = cell
        runLength = 1
      }
    }
    if (runLength >= 5) penalty += 3 + (runLength - 5)
  }

  // Rule 2: 2x2 blocks of same color
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const color = matrix[row]![col]!
      if (
        matrix[row]![col + 1] === color
        && matrix[row + 1]![col] === color
        && matrix[row + 1]![col + 1] === color
      ) {
        penalty += 3
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns preceded or followed by 4 light modules
  const matchPattern = (get: (index: number) => number): number => {
    let matches = 0
    for (let start = 0; start <= size - 11; start += 1) {
      const p1 = (
        get(start) === 1 && get(start + 1) === 0 && get(start + 2) === 1
        && get(start + 3) === 1 && get(start + 4) === 1 && get(start + 5) === 0
        && get(start + 6) === 1 && get(start + 7) === 0 && get(start + 8) === 0
        && get(start + 9) === 0 && get(start + 10) === 0
      )
      const p2 = (
        get(start) === 0 && get(start + 1) === 0 && get(start + 2) === 0
        && get(start + 3) === 0 && get(start + 4) === 1 && get(start + 5) === 0
        && get(start + 6) === 1 && get(start + 7) === 1 && get(start + 8) === 1
        && get(start + 9) === 0 && get(start + 10) === 1
      )
      if (p1 || p2) matches += 1
    }
    return matches * 40
  }
  for (let row = 0; row < size; row += 1) {
    penalty += matchPattern(col => matrix[row]![col]!)
  }
  for (let col = 0; col < size; col += 1) {
    penalty += matchPattern(row => matrix[row]![col]!)
  }

  // Rule 4: proportion of dark modules relative to 50%
  let darkCount = 0
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (matrix[row]![col] === 1) darkCount += 1
    }
  }
  const percent = (darkCount * 100) / (size * size)
  const prev5 = Math.floor(Math.abs(percent - 50) / 5)
  penalty += prev5 * 10

  return penalty
}

function drawFunctionPatterns(version: number, spec: QrVersionSpec): {
  readonly size: number
  readonly functionMask: boolean[][]
  readonly baseMatrix: number[][]
} {
  const size = 17 + 4 * version
  const baseMatrix = Array.from({ length: size }, () => Array<number>(size).fill(0))
  const functionMask = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunctionModule = (col: number, row: number, dark: number) => {
    if (row >= 0 && row < size && col >= 0 && col < size) {
      baseMatrix[row]![col] = dark
      functionMask[row]![col] = true
    }
  }

  // Finder patterns (7x7) + 1-module white separator
  for (const [originCol, originRow] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3))
        const dark = dist <= 3 && dist !== 2 ? 1 : 0
        setFunctionModule(originCol + dx, originRow + dy, dark)
      }
    }
  }

  // Alignment patterns (5x5), skipping overlaps with the 3 finder patterns
  const centers = spec.alignmentCenters
  for (const centerRow of centers) {
    for (const centerCol of centers) {
      if (
        (centerRow <= 8 && centerCol <= 8)
        || (centerRow <= 8 && centerCol >= size - 9)
        || (centerRow >= size - 9 && centerCol <= 8)
      ) {
        continue
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy))
          setFunctionModule(centerCol + dx, centerRow + dy, dist !== 1 ? 1 : 0)
        }
      }
    }
  }

  // Timing patterns
  for (let index = 8; index < size - 8; index += 1) {
    const bit = 1 - (index % 2)
    setFunctionModule(index, 6, bit)
    setFunctionModule(6, index, bit)
  }

  // Reserve format info strips (filled after choosing mask) + fixed dark module
  for (let index = 0; index < 15; index += 1) {
    if (index < 8) {
      setFunctionModule(8, index < 6 ? index : index + 1, 0)
      setFunctionModule(size - 1 - index, 8, 0)
    } else {
      setFunctionModule(index === 8 ? 7 : 14 - index, 8, 0)
      setFunctionModule(8, size - 15 + index, 0)
    }
  }
  setFunctionModule(8, size - 8, 1)

  // Version info blocks for V7–V40
  if (version >= 7) {
    const versionBits = bchVersionBits(version)
    for (let index = 0; index < 18; index += 1) {
      const bit = (versionBits >>> index) & 1
      const major = Math.floor(index / 3)
      const minor = index % 3
      setFunctionModule(size - 11 + minor, major, bit)
      setFunctionModule(major, size - 11 + minor, bit)
    }
  }

  return { size, functionMask, baseMatrix }
}

function writeFormatInfo(matrix: number[][], mask: number): void {
  const size = matrix.length
  const format = bchFormatBits(mask)
  for (let index = 0; index < 15; index += 1) {
    const bit = (format >>> index) & 1
    if (index < 8) {
      matrix[index < 6 ? index : index + 1]![8] = bit
      matrix[8]![size - 1 - index] = bit
    } else {
      matrix[8]![index === 8 ? 7 : 14 - index] = bit
      matrix[size - 15 + index]![8] = bit
    }
  }
}

function placeDataAndMask(
  size: number,
  functionMask: readonly (readonly boolean[])[],
  baseMatrix: readonly (readonly number[])[],
  codewords: readonly number[],
  maskIndex: number,
): number[][] {
  const matrix = baseMatrix.map(row => [...row])
  const maskFn = MASK_PREDICATES[maskIndex]!
  let bitIndex = 0
  const totalBits = codewords.length * 8
  let upward = true

  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step
      for (const col of [right, right - 1]) {
        if (functionMask[row]![col]) continue
        let dark = 0
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >> 3] ?? 0) >>> (7 - (bitIndex % 8))) & 1
          bitIndex += 1
        }
        if (maskFn(row, col)) dark ^= 1
        matrix[row]![col] = dark
      }
    }
    upward = !upward
  }

  writeFormatInfo(matrix, maskIndex)
  return matrix
}

export function patientEntryQr(link: string): number[][] {
  if (link.length === 0) return []
  const bytes = new TextEncoder().encode(link)
  const version = selectVersion(bytes.length)
  if (version === undefined) return []
  const spec = QR_VERSION_SPECS[version - 1]!
  const dataCodewords = encodeDataCodewords(bytes, version, totalDataCodewords(spec))
  const interleaved = interleaveCodewords(dataCodewords, spec)
  const { size, functionMask, baseMatrix } = drawFunctionPatterns(version, spec)

  let bestMatrix: number[][] | undefined
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let maskIndex = 0; maskIndex < 8; maskIndex += 1) {
    const candidate = placeDataAndMask(size, functionMask, baseMatrix, interleaved, maskIndex)
    const score = penaltyScore(candidate)
    if (score < bestPenalty) {
      bestPenalty = score
      bestMatrix = candidate
    }
  }
  return bestMatrix ?? []
}
