import { describe, expect, it } from 'vitest'
import { patientEntryQr as previsitQr } from '../../shell/patient-entry-qr.ts'

function expectFinderPattern(matrix: number[][], originCol: number, originRow: number) {
  for (let dy = 0; dy < 7; dy += 1) {
    for (let dx = 0; dx < 7; dx += 1) {
      const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3))
      const expectedDark = dist === 3 || dist <= 1 ? 1 : 0
      expect(matrix[originRow + dy]?.[originCol + dx]).toBe(expectedDark)
    }
  }
}

function assertQrInvariants(matrix: number[][]) {
  const size = matrix.length
  expect(size).toBeGreaterThanOrEqual(21)
  expect((size - 17) % 4).toBe(0)
  for (const row of matrix) {
    expect(row.length).toBe(size)
  }

  expectFinderPattern(matrix, 0, 0)
  expectFinderPattern(matrix, size - 7, 0)
  expectFinderPattern(matrix, 0, size - 7)

  // Timing patterns along row 6 and column 6
  for (let index = 8; index < size - 8; index += 1) {
    const expectedBit = 1 - (index % 2)
    expect(matrix[6]?.[index]).toBe(expectedBit)
    expect(matrix[index]?.[6]).toBe(expectedBit)
  }

  // Dark module invariant at (8, size - 8)
  expect(matrix[size - 8]?.[8]).toBe(1)
}

describe('previsitQr ISO/IEC 18004 Byte-mode encoder', () => {
  it('returns an empty matrix for empty input and oversized (>2953B) input', () => {
    expect(previsitQr('')).toEqual([])
    expect(previsitQr('a'.repeat(2954))).toEqual([])
  })

  it('encodes short local links cleanly', () => {
    const matrix = previsitQr('http://127.0.0.1:51888/p/previsit#AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE')
    assertQrInvariants(matrix)
    expect(matrix.length).toBeGreaterThanOrEqual(33) // Version >= 4 for ~78 bytes
  })

  it('supports URLs longer than the legacy 106-byte ceiling (e.g. LAN/domain reverse proxies)', () => {
    const url = 'https://outpatient-portal.ankang-central-hospital.example.com/his/previsit-gateway/p/previsit#0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'
    expect(new TextEncoder().encode(url).length).toBeGreaterThan(106)
    const matrix = previsitQr(url)
    assertQrInvariants(matrix)
    expect(matrix.length).toBeGreaterThanOrEqual(45) // Version >= 7
  })

  it('supports long >300-byte reverse-proxy URLs with multi-block interleaving (Version 10+)', () => {
    const longPath = '/gateway/tenant-hospital-preview/department-cardiology/outpatient-previsit'
    const token = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'
    const url = `https://very-long-reverse-proxy.internal.clinmesh.example.org:8443${longPath.repeat(4)}/p/previsit#${token}`
    expect(new TextEncoder().encode(url).length).toBeGreaterThan(300)
    const matrix = previsitQr(url)
    assertQrInvariants(matrix)
    const version = (matrix.length - 17) / 4
    expect(version).toBeGreaterThanOrEqual(10)
    expect(version).toBeLessThanOrEqual(40)
  })
})
