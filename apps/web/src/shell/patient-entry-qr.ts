function multiply(left: number, right: number) {
  let product = 0
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d)
    if ((right >>> bit) & 1) product ^= left
  }
  return product
}

function parity(data: number[]) {
  let generator = [1]
  let root = 1
  for (let power = 0; power < 26; power++) {
    generator = [...generator, 0].map((value, index) => value ^ multiply(generator[index - 1] ?? 0, root))
    root = multiply(root, 2)
  }
  const result = Array<number>(26).fill(0)
  for (const byte of data) {
    const factor = byte ^ result.shift()!
    result.push(0)
    for (const [index, value] of result.entries()) result[index] = value ^ multiply(generator[index + 1]!, factor)
  }
  return result
}

export function patientEntryQr(link: string) {
  const bytes = new TextEncoder().encode(link)
  if (bytes.length > 106) return []
  const data = [0x40 | (bytes.length >> 4)]
  let previous = bytes.length
  for (const byte of bytes) {
    data.push(((previous & 15) << 4) | (byte >> 4))
    previous = byte
  }
  data.push((previous & 15) << 4)
  for (let pad = 0; data.length < 108; pad++) data.push(pad % 2 ? 0x11 : 0xec)
  const words = data.concat(parity(data))
  const size = 37
  const matrix = Array.from({ length: size }, () => Array<number>(size).fill(-1))
  function mark(column: number, row: number, value: number) {
    if (row >= 0 && row < size && column >= 0 && column < size) matrix[row]![column] = value
  }
  for (let index = 0; index < size; index++) {
    mark(index, 6, 1 - index % 2)
    mark(6, index, 1 - index % 2)
  }
  for (const [centerX, centerY] of [[3, 3], [33, 3], [3, 33], [30, 30]] as const) {
    const radius = centerX === 30 ? 2 : 4
    for (let row = -radius; row <= radius; row++) {
      for (let column = -radius; column <= radius; column++) {
        const distance = Math.max(Math.abs(column), Math.abs(row))
        mark(centerX + column, centerY + row, Number(radius === 2 ? distance !== 1 : distance !== 2 && distance !== 4))
      }
    }
  }
  for (let index = 0; index < 15; index++) {
    const bit = (0x77c4 >> index) & 1
    if (index < 8) mark(8, index < 6 ? index : index + 1, bit)
    else mark(index === 8 ? 7 : 14 - index, 8, bit)
    if (index < 8) mark(size - 1 - index, 8, bit)
    else mark(8, size - 15 + index, bit)
  }
  mark(8, size - 8, 1)
  let offset = 0
  let upward = true
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (const column of [right, right - 1]) {
        if (matrix[row]![column] !== -1) continue
        const bit = ((words[offset >> 3] ?? 0) >> (7 - offset % 8)) & 1
        mark(column, row, bit ^ Number((column + row) % 2 === 0))
        offset++
      }
    }
    upward = !upward
  }
  return matrix
}
