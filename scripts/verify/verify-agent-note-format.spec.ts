import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateAgentNotes } from './verify-agent-note-format.ts'

const tempDirs: string[] = []

function makeTempDecisionsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-agent-notes-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-agent-note-format core rules', () => {
  it('passes valid implemented and proposed Agent Notes with repository-relative links', () => {
    const root = makeTempDecisionsDir()
    mkdirSync(join(root, 'implemented', 'architecture'), { recursive: true })
    mkdirSync(join(root, 'proposed', 'feature'), { recursive: true })
    writeFileSync(
      join(root, 'implemented', 'architecture', '2026-12-01-valid-note.md'),
      [
        '# Agent Note: Valid architecture note',
        '',
        'Status: implemented',
        '',
        '## Problem',
        '',
        'See [Architecture](../../../ARCHITECTURE.md).',
        '',
        '## Decision',
        '',
        'Keep boundaries strict.',
        '',
        '## Alternatives considered',
        '',
        'None.',
        '',
        '## Consequences',
        '',
        'Cleaner separation.',
        '',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'proposed', 'feature', '2026-12-01-valid-proposal.md'),
      [
        '# Agent Note: Valid proposal note',
        '',
        'Status: proposed',
        '',
        '## Problem',
        '',
        'Need clear boundaries.',
        '',
        '## Proposal',
        '',
        'Add boundary guard.',
        '',
        '## Alternatives considered',
        '',
        'Manual review.',
        '',
        '## Acceptance criteria',
        '',
        'Tests pass.',
        '',
        '## Risks',
        '',
        'Low.',
        '',
      ].join('\n'),
    )

    const result = validateAgentNotes(root)
    expect(result.checked).toBe(2)
    expect(result.errors).toEqual([])
  })

  it('flags invalid status, missing required sections, disallowed implemented sections, and GitHub blob URLs', () => {
    const root = makeTempDecisionsDir()
    mkdirSync(join(root, 'implemented', 'process'), { recursive: true })
    writeFileSync(
      join(root, 'implemented', 'process', '2026-12-01-bad-note.md'),
      [
        '# Wrong Heading',
        '',
        'Status: proposed',
        '',
        '## Proposal',
        '',
        'Bad link: https://github.com/CaiZongyuan/clinmesh/blob/main/docs/ARCHITECTURE.md',
        '',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'implemented', 'process', 'missing-date-prefix.md'),
      '# Agent Note: Bad filename\n',
    )

    const result = validateAgentNotes(root)
    expect(result.checked).toBe(1)
    expect(result.errors.some(e => e.includes('filename must be yyyy-mm-dd-topic.md'))).toBe(true)
    expect(result.errors.some(e => e.includes('line 1 must be # Agent Note:'))).toBe(true)
    expect(result.errors.some(e => e.includes('does not match implemented status'))).toBe(true)
    expect(result.errors.some(e => e.includes('the first section must be ## Problem'))).toBe(true)
    expect(result.errors.some(e => e.includes('missing ## Decision'))).toBe(true)
    expect(result.errors.some(e => e.includes('## Proposal is not an allowed implemented section'))).toBe(true)
    expect(result.errors.some(e => e.includes('use repository-relative link'))).toBe(true)
  })
})
