import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyOntologyDirectory } from './verify-ontology.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const OUTPATIENT_DIR = resolve(REPO_ROOT, 'docs', 'ontology', 'outpatient')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-ontology core rules', () => {
  it('validates the repository outpatient ontology package with zero hard errors', () => {
    const { loaded, report, projection } = verifyOntologyDirectory(OUTPATIENT_DIR, REPO_ROOT)
    expect(loaded.manifest.projectId).toBe('clinmesh-outpatient')
    expect(report.valid).toBe(true)
    expect(report.errorCount).toBe(0)
    expect(projection.meta.counts.boundOperations).toBeGreaterThan(0)
  })

  it('reports BINDING_MISSING_SOURCE_FILE when a binding points to a missing repository file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-verify-ontology-'))
    tempDirs.push(dir)
    cpSync(OUTPATIENT_DIR, dir, { recursive: true })

    const bindingsPath = join(dir, 'bindings.yaml')
    const raw = readFileSync(bindingsPath, 'utf8')
    const broken = raw.replace(
      /path:\s*apps\/server\/[^\r\n]+/,
      'path: apps/server/src/does-not-exist-in-repo.ts',
    )
    expect(broken).not.toBe(raw)
    writeFileSync(bindingsPath, broken, 'utf8')

    const { report } = verifyOntologyDirectory(dir, REPO_ROOT)
    expect(report.valid).toBe(false)
    expect(report.diagnostics.some(d => d.code === 'BINDING_MISSING_SOURCE_FILE')).toBe(true)
  })
})
