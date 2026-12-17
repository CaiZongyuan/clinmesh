import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createHospitalBaseline,
  syntheticNhcMedicalServiceSnapshot,
  syntheticNhsaMedicationProductSnapshot,
  syntheticWstValueSetSnapshot,
} from '../src/modules/hospital-catalog/index.ts'

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const LEGACY_HOSPITAL_NAME = '仁' + '和'
// 冻结验收用例集由负责人冻结、按 SYS-04 逐字节校验哈希，不得改写；其中的医院名只是用例场景描述，
// 不进入任何运行数据。这里按精确路径豁免，不按目录或模式放宽。
const FROZEN_EXTERNAL_ARTIFACTS = new Set(['data/manifests/acceptance-cases.json'])
const BINARY_EXTENSIONS = new Set([
  '.db',
  '.dcm',
  '.gif',
  '.gz',
  '.ico',
  '.jpeg',
  '.jpg',
  '.otf',
  '.pdf',
  '.png',
  '.sqlite',
  '.svs',
  '.tar',
  '.ttf',
  '.webp',
  '.woff',
  '.woff2',
  '.zip',
])

function listTrackedTextFiles(): string[] {
  const output = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const files: string[] = []
  for (const entry of output.split('\0')) {
    if (entry === '') continue
    const tabIndex = entry.indexOf('\t')
    if (tabIndex === -1) continue
    const metadata = entry.slice(0, tabIndex)
    const relativePath = entry.slice(tabIndex + 1)
    // Skip git submodules (160000) and symlinks (120000) as well as binary assets.
    if (metadata.startsWith('160000 ') || metadata.startsWith('120000 ')) continue
    if (BINARY_EXTENSIONS.has(extname(relativePath).toLowerCase())) continue
    files.push(relativePath)
  }
  return files
}

describe('ClinMesh synthetic hospital & manufacturer naming guard', () => {
  it('contains zero occurrences of the retired synthetic hospital name across tracked files', () => {
    const trackedFiles = listTrackedTextFiles()
    expect(trackedFiles.length).toBeGreaterThan(100)
    for (const frozenPath of FROZEN_EXTERNAL_ARTIFACTS) expect(trackedFiles).toContain(frozenPath)
    const offendingFiles: string[] = []
    for (const relativePath of trackedFiles) {
      if (FROZEN_EXTERNAL_ARTIFACTS.has(relativePath)) continue
      const absolutePath = resolve(REPOSITORY_ROOT, relativePath)
      if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) continue
      const content = readFileSync(absolutePath, 'utf8')
      if (content.includes(LEGACY_HOSPITAL_NAME)) {
        offendingFiles.push(relativePath)
      }
    }
    expect(offendingFiles).toEqual([])
  })

  it('uses ClinMesh naming for the synthetic hospital baseline and synthetic medication manufacturers', () => {
    const baseline = createHospitalBaseline(
      syntheticNhsaMedicationProductSnapshot,
      syntheticNhcMedicalServiceSnapshot,
      syntheticWstValueSetSnapshot,
    )
    expect(baseline.hospital.name).toBe('ClinMesh 临床仿真医院')
    for (const product of syntheticNhsaMedicationProductSnapshot) {
      expect(product.manufacturer).not.toContain(LEGACY_HOSPITAL_NAME)
      expect(product.manufacturer).toMatch(/^ClinMesh 仿真制药/)
    }
    const syntheticMedications = baseline.catalog.medications.filter(medication => [
      'medication-acetaminophen',
      'medication-metformin',
      'medication-amlodipine',
      'medication-oseltamivir',
    ].includes(medication.id))
    expect(syntheticMedications).toHaveLength(4)
    for (const medication of baseline.catalog.medications) {
      expect(medication.product.manufacturer).not.toContain(LEGACY_HOSPITAL_NAME)
    }
    for (const medication of syntheticMedications) {
      expect(medication.product.manufacturer).toMatch(/^ClinMesh 仿真制药/)
    }
  })
})
