import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyMarkdownFiles, verifyTopLevelDocsAllowlist } from './verify-docs.ts'

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-verify-docs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-docs core rules', () => {
  it('enforces the 8 fixed uppercase top-level docs/*.md allowlist', () => {
    const repo = makeTempRepo()
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'ARCHITECTURE.md'), '# Architecture\n')
    writeFileSync(join(repo, 'docs', 'extra-notes.md'), '# Extra\n')

    const errors = verifyTopLevelDocsAllowlist(repo)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('docs/extra-notes.md')
  })

  it('detects missing trailing newline, unbalanced code fences, broken relative links, and missing heading anchors', () => {
    const repo = makeTempRepo()
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'target.md'), '# Target\n\n## Existing Section\n')
    writeFileSync(
      join(repo, 'docs', 'broken.md'),
      [
        '# Broken',
        '',
        '[missing file](./does-not-exist.md)',
        '[missing anchor](./target.md#non-existent)',
        '[valid anchor](./target.md#existing-section)',
        '```ts',
        'const x = 1',
      ].join('\n'),
    )

    const errors = verifyMarkdownFiles(repo, ['docs/broken.md', 'docs/target.md'])
    expect(errors.some(e => e.includes('file must end with one newline'))).toBe(true)
    expect(errors.some(e => e.includes('unbalanced fenced code blocks'))).toBe(true)
    expect(errors.some(e => e.includes('missing relative target'))).toBe(true)
    expect(errors.some(e => e.includes('missing heading anchor'))).toBe(true)
    expect(errors.some(e => e.includes('existing-section'))).toBe(false)
  })
})
