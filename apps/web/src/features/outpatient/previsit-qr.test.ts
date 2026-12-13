import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { previsitQr } from './previsit-qr.ts'

it('一次性链接与 qrencode 4.1.1 的版本 5-L 字节模式掩码 0 矩阵一致，过长退回链接', () => {
  const matrix = previsitQr('https://synthetic.example/p/previsit#' + '28'.padStart(43, '0'))
  expect(matrix).toHaveLength(37)
  expect(createHash('sha256').update(matrix.map(row => row.join('')).join('')).digest('hex'))
    .toBe('ccc4ae7c7bc9c770437cf875d37a32830f29a35f4848c02e4ff5d534ba1a2d37')
  expect(previsitQr('a'.repeat(107))).toEqual([])
})
