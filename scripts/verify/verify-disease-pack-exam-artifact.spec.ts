import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildForbiddenExamReadPreload } from './verify-disease-pack-exam-artifact.ts'

const tempDirs: string[] = []

function createIsolatedGuardFixture() {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-exam-guard-'))
  tempDirs.push(root)
  const isolated = join(root, 'isolated')
  const allowedFile = join(isolated, 'node_modules', 'google-auth-library', 'build', 'src', 'index.js')
  const unallowedDepFile = join(isolated, 'node_modules', 'better-sqlite3', 'src', 'better_sqlite3.cpp')
  const repoSrcFile = join(root, 'repo', 'apps', 'server', 'src', 'index.ts')
  const repoNodeModulesSrcFile = join(root, 'repo', 'node_modules', '@clinmesh', 'core', 'src', 'disease-pack.ts')
  const symlinkEscape = join(isolated, 'node_modules', 'google-auth-library', 'build', 'src', 'escape.ts')

  mkdirSync(join(isolated, 'node_modules', 'google-auth-library', 'build', 'src'), { recursive: true })
  mkdirSync(join(isolated, 'node_modules', 'better-sqlite3', 'src'), { recursive: true })
  mkdirSync(join(root, 'repo', 'apps', 'server', 'src'), { recursive: true })
  mkdirSync(join(root, 'repo', 'node_modules', '@clinmesh', 'core', 'src'), { recursive: true })

  writeFileSync(allowedFile, 'export const ok = true;\n')
  writeFileSync(unallowedDepFile, '// native source\n')
  writeFileSync(repoSrcFile, 'export const projectSource = true;\n')
  writeFileSync(repoNodeModulesSrcFile, 'export const workspaceSource = true;\n')
  symlinkSync(repoSrcFile, symlinkEscape)

  const preload = join(isolated, 'forbid-source.mjs')
  writeFileSync(preload, buildForbiddenExamReadPreload(isolated, 'FORBIDDEN_EXAM_READ'))

  const probeRead = (expression: string) => spawnSync(
    process.execPath,
    ['--import', preload, '--input-type=module', '-e', `import { readFileSync } from 'node:fs'; readFileSync(${expression}, 'utf8');`],
    { cwd: isolated, encoding: 'utf8', timeout: 15_000 },
  )

  return {
    isolated,
    allowedFile,
    unallowedDepFile,
    repoSrcFile,
    repoNodeModulesSrcFile,
    symlinkEscape,
    probeRead,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('verify-disease-pack-exam-artifact source read guard', () => {
  it('allows reading allowlisted isolated production dependency build/src files by path or file URL', () => {
    const fixture = createIsolatedGuardFixture()

    const byPath = fixture.probeRead(JSON.stringify(fixture.allowedFile))
    expect(byPath.status, byPath.stderr).toBe(0)

    const byUrl = fixture.probeRead(`new URL(${JSON.stringify(pathToFileURL(fixture.allowedFile).href)})`)
    expect(byUrl.status, byUrl.stderr).toBe(0)
  })

  it('rejects reading project source files including real repository src, repo node_modules, path traversal, symlinks, and non-allowlisted deps', () => {
    const fixture = createIsolatedGuardFixture()
    const realProjectSource = resolve(import.meta.dirname, '../../apps/server/src/index.ts')
    const traversalPath = join(
      fixture.isolated,
      'node_modules',
      'google-auth-library',
      'build',
      'src',
      '..',
      '..',
      '..',
      '..',
      '..',
      'repo',
      'apps',
      'server',
      'src',
      'index.ts',
    )

    for (const [label, target] of [
      ['real repository source file', realProjectSource],
      ['fixture project src file', fixture.repoSrcFile],
      ['repository node_modules src path outside isolated dir', fixture.repoNodeModulesSrcFile],
      ['dot-dot traversal from allowlisted prefix into project src', traversalPath],
      ['symlink inside allowlisted prefix pointing to project src', fixture.symlinkEscape],
      ['non-allowlisted dependency src inside isolated node_modules', fixture.unallowedDepFile],
    ] as const) {
      const result = fixture.probeRead(JSON.stringify(target))
      expect(result.status, `expected rejection for ${label}`).not.toBe(0)
      expect(result.stderr, `expected FORBIDDEN_EXAM_READ for ${label}`).toContain('FORBIDDEN_EXAM_READ:')
    }
  })
})
