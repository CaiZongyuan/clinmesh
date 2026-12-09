import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyProductionArtifacts } from './verify-production-artifacts.ts'

const tempDirs: string[] = []

function createFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-prod-artifacts-'))
  tempDirs.push(root)
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath)
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
  }
  return root
}

function cleanFixtureFiles(): Record<string, string> {
  const triggersJson = `${JSON.stringify({ triggers: [] }, null, 2)}\n`
  const triggersSha = createHash('sha256').update(triggersJson).digest('hex')
  return {
    'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server', dependencies: { hono: '4.13.3' } }),
    'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web', dependencies: { react: '19.2.3' } }),
    'apps/server/dist/index.js': 'export const app = () => "/api/agents/sessions";\n',
    'apps/server/dist/disease-packs/sample-pack/manifest.json': JSON.stringify({
      formatVersion: 2,
      id: 'sample-pack',
      signingKeyId: null,
      version: '1.0.0',
    }),
    'apps/server/dist/disease-packs/sample-pack/checksums.json': JSON.stringify({
      files: [{ path: 'data/triggers.json', sha256: triggersSha }],
    }),
    'apps/server/dist/disease-packs/sample-pack/data/triggers.json': triggersJson,
    'apps/web/dist/index.html': '<!doctype html><html><body><script src="/assets/main.js"></script></body></html>\n',
    'apps/web/dist/assets/main.js': 'export const routes = ["/", "/settings", "/settings/developer/canvas"];\n',
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { force: true, recursive: true })
  }
})

describe('verifyProductionArtifacts', () => {
  it('passes on clean server and web production build artifacts', () => {
    const root = createFixture(cleanFixtureFiles())
    const result = verifyProductionArtifacts(root)

    expect(result.violations).toEqual([])
    expect(result.scannedFiles).toEqual({ server: 4, web: 2 })
  })

  it('rejects missing or tampered shipped official disease packs in server dist', () => {
    const missingPacksRoot = createFixture({
      'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server' }),
      'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web' }),
      'apps/server/dist/index.js': 'export const ok = true;\n',
      'apps/web/dist/index.html': '<!doctype html><html></html>\n',
      'apps/web/dist/assets/main.js': 'export const ok = true;\n',
    })
    const missingResult = verifyProductionArtifacts(missingPacksRoot)
    expect(missingResult.violations.some(v => v.category === 'missing-official-disease-packs')).toBe(true)

    const tamperedRoot = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/disease-packs/sample-pack/data/triggers.json': '{"triggers":["tampered"]}\n',
    })
    const tamperedResult = verifyProductionArtifacts(tamperedRoot)
    expect(tamperedResult.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('checksum mismatch'))).toBe(true)
  })

  it('fails closed when server or web dist directories or entrypoints are missing', () => {
    const root = createFixture({
      'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server' }),
      'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web' }),
    })
    const result = verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.target === 'server' && v.category === 'missing-build-artifact')).toBe(true)
    expect(result.violations.some(v => v.target === 'web' && v.category === 'missing-build-artifact')).toBe(true)
  })

  it('rejects dev-only component catalog routes, chunks, and markers in web production bundles', () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/web/dist/assets/component-catalog-abc123.js': 'export const x = "component-catalog-sink";\n',
      'apps/web/dist/assets/main.js': 'const r = { path: "/components" }; const s = "/settings/developer/components";\n',
    })
    const result = verifyProductionArtifacts(root)

    const catalogViolations = result.violations.filter(v => v.category === 'dev-component-catalog')
    expect(catalogViolations.length).toBeGreaterThanOrEqual(4)
  })

  it('rejects dev-reflection routes, tools, disk writers, and chunks in server and web production bundles', () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/assets/agent-dev-reflection-123.js': 'export const t = "dev_reflect_friction";\n',
      'apps/server/dist/index.js': 'app.get("/api/agents/dev-reflections", () => persistDevReflectionToDisk());\n',
      'apps/web/dist/assets/main.js': 'const p = "/settings/developer/reflections"; const id = "assistant-dev-reflection-card";\n',
    })
    const result = verifyProductionArtifacts(root)

    const reflViolations = result.violations.filter(v => v.category === 'dev-reflection')
    expect(reflViolations.some(v => v.target === 'server')).toBe(true)
    expect(reflViolations.some(v => v.target === 'web')).toBe(true)
    expect(reflViolations.length).toBeGreaterThanOrEqual(5)
  })

  it('rejects removed placeholder notifications UI in web production bundles', () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/web/dist/assets/main.js': 'const text = "当前无待处理通知";\n',
    })
    const result = verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.category === 'placeholder-notifications')).toBe(true)
  })

  it('rejects agent benchmarks, docs portal, and local dev launcher references in production bundles', () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/package.json': JSON.stringify({
        name: '@clinmesh/server',
        dependencies: { '@clinmesh/docs': 'workspace:*' },
      }),
      'apps/server/dist/assets/magpie-runner-abc.js': 'import "apps/server/benchmarks/run-benchmark";\n',
      'apps/server/dist/assets/backend-tasks-def.js': 'export const f = "clinical-fixture";\n',
      'apps/server/dist/index.js': 'import "scripts/dev/dev-lan.ts";\n',
      'apps/web/dist/assets/main.js': 'import "@clinmesh/docs"; const x = "project-doc-site";\n',
    })
    const result = verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.category === 'agent-benchmarks' && v.file.includes('magpie-runner'))).toBe(true)
    expect(result.violations.some(v => v.category === 'agent-benchmarks' && v.file.includes('backend-tasks'))).toBe(true)
    expect(result.violations.some(v => v.category === 'docs-portal' && v.target === 'package-manifest')).toBe(true)
    expect(result.violations.some(v => v.category === 'docs-portal' && v.target === 'web')).toBe(true)
    expect(result.violations.some(v => v.category === 'local-dev-launcher' && v.target === 'server')).toBe(true)
  })
})
