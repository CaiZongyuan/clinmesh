import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyPackageBoundaries } from './verify-package-boundaries.ts'

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-pkg-boundaries-'))
  tempDirs.push(dir)
  return dir
}

function writeRel(repo: string, relPath: string, content: string): void {
  const full = join(repo, relPath)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-package-boundaries core rules', () => {
  it('blocks node:* imports in platform-agnostic core src/** while allowing tests/** and packages/ontology/src/node.ts', () => {
    const repo = makeTempRepo()

    // Allowed: tests/** and explicit packages/ontology/src/node.ts subpath
    writeRel(repo, 'packages/contracts/tests/native-esm.test.ts', `import { readFileSync } from 'node:fs'\nvoid readFileSync\n`)
    writeRel(repo, 'packages/ontology/tests/validator.test.ts', `import { resolve } from 'node:path'\nvoid resolve\n`)
    writeRel(repo, 'packages/ontology/src/node.ts', `import { existsSync } from 'node:fs'\nexport const ok = Boolean(existsSync)\n`)

    expect(verifyPackageBoundaries(repo)).toEqual([])

    // Forbidden: node:* and every bare Node builtin (including events/buffer/assert/timers) in core src/**
    writeRel(repo, 'packages/ontology/src/schema.ts', `import { readFileSync } from 'node:fs'\nexport const bad = readFileSync\n`)
    writeRel(repo, 'packages/core/src/helper.ts', `import { EventEmitter } from 'events'\nexport const ee = new EventEmitter()\n`)
    writeRel(repo, 'apps/server/src/domain/order.ts', `import { Buffer } from 'buffer'\nexport const b = Buffer.from('x')\n`)

    const errors = verifyPackageBoundaries(repo)
    expect(errors.some(e => e.startsWith('packages/ontology/src/schema.ts:'))).toBe(true)
    expect(errors.some(e => e.startsWith('packages/core/src/helper.ts:'))).toBe(true)
    expect(errors.some(e => e.startsWith('apps/server/src/domain/order.ts:'))).toBe(true)
    expect(errors.some(e => e.includes('packages/ontology/src/node.ts'))).toBe(false)
    expect(errors.some(e => e.includes('tests/'))).toBe(false)
  })

  it('blocks @clinmesh/core imports inside packages/ui and framework/env leakage in contracts', () => {
    const repo = makeTempRepo()
    writeRel(repo, 'packages/ui/src/button.tsx', `import { x } from '@clinmesh/core/x'\nexport const b = x\n`)
    writeRel(repo, 'packages/contracts/src/bad.ts', `import { Hono } from 'hono'\nexport const env = process.env.SECRET\nvoid Hono\n`)

    const errors = verifyPackageBoundaries(repo)
    expect(errors.some(e => e.startsWith('packages/ui/src/button.tsx:'))).toBe(true)
    expect(errors.some(e => e.startsWith('packages/contracts/src/bad.ts:'))).toBe(true)
  })
})
