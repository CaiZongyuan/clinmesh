import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { hisOperationCatalog } from '../../../packages/contracts/src/his-operations.ts'
import { loadClinMeshOntologyPackage } from '../../../packages/ontology/src/bindings.ts'
import { projectClinMeshOntology } from '../../../packages/ontology/src/projection.ts'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  FORBIDDEN_PUBLIC_PREFIXES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
} from '../public-manifest.ts'
import { extractAllPortalProjections } from './extractors/index.ts'
import {
  deriveAgentSurfaceStats,
  deriveArchitectureProjection,
  rewriteMarkdownLinks,
  sanitizeMarkdownForMdx,
} from './project-doc-site.ts'
import {
  REQUIRED_PORTAL_DIST_FILES,
  findForbiddenSearchIndexPrefix,
  verifyDocsDist,
} from './verify-docs-dist.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')

describe('project-doc-site deterministic projection & allowlist', () => {
  it('enforces strict public allowlist excluding all private prefixes', () => {
    for (const prefix of FORBIDDEN_PUBLIC_PREFIXES) {
      expect(isForbiddenPublicSource(`${prefix}secret.md`)).toBe(true)
    }
    for (const page of PUBLIC_DOC_PAGES) {
      expect(isForbiddenPublicSource(page.source)).toBe(false)
    }
  })

  it('rewrites allowlisted links to portal routes and non-public repo links to pinned commit URLs', () => {
    const sample = [
      '参见 [系统架构](ARCHITECTURE.md#按任务查找合同) 与 [工程记忆](memory/memory.md) 以及 [合约源码](../packages/contracts/src/his-operations.ts:10)。',
    ].join('\n')
    const rewritten = rewriteMarkdownLinks(sample, {
      sourcePath: 'docs/PRODUCT.md',
      route: 'docs/overview.md',
      pages: PUBLIC_DOC_PAGES,
      rootDir: repoRoot,
      repositoryRef: 'deadbeef1234',
      repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
    })
    expect(rewritten).toContain('](../architecture/overview.md#按任务查找合同)')
    expect(rewritten).toContain('](https://github.com/CaiZongyuan/clinmesh/blob/deadbeef1234/docs/memory/memory.md)')
    expect(rewritten).toContain('](https://github.com/CaiZongyuan/clinmesh/blob/deadbeef1234/packages/contracts/src/his-operations.ts#L10)')
  })

  it('escapes bare MDX-breaking angle brackets and braces outside code fences while keeping HTML anchors and inline code', () => {
    const input = [
      '<a id="anchor-1"></a>',
      '普通文本中含 <10 岁与 {id} 占位符，但 `Array<string>` 和 `{ok: true}` 不变。',
      '```ts',
      'const x: Array<number> = [1, 2]; const obj = { a: 1 }',
      '```',
    ].join('\n')
    const out = sanitizeMarkdownForMdx(input)
    expect(out).toContain('<a id="anchor-1"></a>')
    expect(out).toContain('&lt;10 岁与 &#123;id&#125;')
    expect(out).toContain('`Array<string>`')
    expect(out).toContain('`{ok: true}`')
    expect(out).toContain('const x: Array<number> = [1, 2]; const obj = { a: 1 }')
  })

  it('deterministically derives architecture projection & agent stats from real workspace metadata', () => {
    const first = deriveArchitectureProjection(repoRoot)
    const second = deriveArchitectureProjection(repoRoot)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(first.modules.some(m => m.id === 'apps/docs' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.id === 'packages/ontology' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.id === 'docs/ontology/outpatient' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.status === 'planned')).toBe(true)

    const stats = deriveAgentSurfaceStats()
    expect(stats.totalOperations).toBeGreaterThanOrEqual(200)
    expect(stats.byRisk.read + stats.byRisk.write + stats.byRisk.highRiskWrite).toBe(stats.totalOperations)
  })

  it('deterministically derives lean landingSummary with real benchmark tracks, implemented updates, and zero leaks', () => {
    const loaded = loadClinMeshOntologyPackage(resolve(repoRoot, 'docs/ontology/outpatient'))
    const ontology = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )
    const agentSurface = deriveAgentSurfaceStats()
    const first = extractAllPortalProjections({ rootDir: repoRoot, ontology, agentSurface }).landingSummary
    const second = extractAllPortalProjections({ rootDir: repoRoot, ontology, agentSurface }).landingSummary

    const serialized = JSON.stringify(first)
    expect(serialized).toBe(JSON.stringify(second))
    expect(serialized.length).toBeLessThan(16_000)
    expect(first.benchmarks.totalRuns).toBeGreaterThanOrEqual(40)
    expect(first.benchmarks.zeroTruthLeaks).toBe(true)
    expect(first.benchmarks.tracks.map(t => t.id)).toStrictEqual(['backend', 'frontend'])
    expect(first.recentUpdates).toHaveLength(4)
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `Forbidden pattern matched: ${rule.label}`).toBe(false)
    }
  })

  it('scans structured search_index JSON across all 13 FORBIDDEN_PUBLIC_PREFIXES + private benchmarks without false positives on public prose (#640)', () => {
    expect(FORBIDDEN_PUBLIC_PREFIXES).toHaveLength(13)

    // Every forbidden prefix (plus docs/benchmarks/) must be caught on routePath / source
    for (const prefix of [...FORBIDDEN_PUBLIC_PREFIXES, 'docs/benchmarks/']) {
      const sample = prefix.endsWith('/') ? `${prefix}secret-page` : `${prefix}.local`
      expect(findForbiddenSearchIndexPrefix(`/${sample}`), `Expected rejection for /${sample}`).not.toBeNull()
      expect(findForbiddenSearchIndexPrefix(sample), `Expected rejection for ${sample}`).not.toBeNull()
      expect(findForbiddenSearchIndexPrefix(`/clinmesh/${sample}`), `Expected rejection for /clinmesh/${sample}`).not.toBeNull()
    }
    expect(findForbiddenSearchIndexPrefix('/memory/engineering')).not.toBeNull()
    expect(findForbiddenSearchIndexPrefix('/architecture/decisions/proposed/secret')).not.toBeNull()
    expect(findForbiddenSearchIndexPrefix('/benchmarks/agent-harness/raw')).not.toBeNull()

    // Public routes must pass cleanly
    for (const allowedRoute of [
      '/docs/agent-development',
      '/architecture/decisions/interactive-docs-ontology-portal',
      '/agent/traces',
      '/docs/data',
      '/sandbox/',
    ]) {
      expect(findForbiddenSearchIndexPrefix(allowedRoute), `Unexpected false positive on ${allowedRoute}`).toBeNull()
    }

    // End-to-end verifyDocsDist against a synthetic dist directory
    const tempDist = mkdtempSync(join(tmpdir(), 'clinmesh-verify-dist-'))
    try {
      for (const rel of REQUIRED_PORTAL_DIST_FILES) {
        const abs = join(tempDist, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '<!doctype html><html><body>ok</body></html>', 'utf8')
      }

      // 1. Public doc prose mentioning directory names like docs/memory/ or .agents/ MUST NOT false-positive
      mkdirSync(join(tempDist, 'static'), { recursive: true })
      const indexFile = join(tempDist, 'static', 'search_index.zh.test.json')
      writeFileSync(indexFile, JSON.stringify([
        {
          title: 'Agent 工程开发规范',
          routePath: '/docs/agent-development',
          content: '禁止同步 docs/memory/、docs/research/、.agents/、.prototypes/ 与 .env 目录。',
          frontmatter: { title: 'Agent 工程开发规范' },
        },
      ]), 'utf8')
      expect(verifyDocsDist(tempDist).errors).toEqual([])

      // 2. Any forbidden routePath or source field in search_index MUST fail
      writeFileSync(indexFile, JSON.stringify([
        {
          title: 'Leaked Memory',
          routePath: '/docs/memory/private-notes',
          content: 'harmless text',
        },
        {
          title: 'Leaked Benchmark',
          routePath: '/agent/custom',
          source: 'docs/benchmarks/agent-harness/raw-truth.json',
          content: 'harmless text',
        },
      ]), 'utf8')
      const leakCheck = verifyDocsDist(tempDist)
      expect(leakCheck.errors.some(e => e.includes('docs/memory/'))).toBe(true)
      expect(leakCheck.errors.some(e => e.includes('docs/benchmarks/'))).toBe(true)
    } finally {
      rmSync(tempDist, { recursive: true, force: true })
    }
  })
})
