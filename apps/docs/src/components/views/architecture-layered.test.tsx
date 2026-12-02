import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import { extractArchitectureProjection } from '../../../scripts/extractors/extract-architecture.ts'

vi.mock('@rspress/core/runtime', () => ({
  useInRouterContext: () => false,
  Link: ({
    to,
    className,
    children,
  }: {
    to: string
    className?: string
    children?: ReactNode
  }) => (
    <a className={className} href={to}>
      {children}
    </a>
  ),
}))

import type { PortalBuildMeta } from '../source-link.tsx'
import { ArchitectureLayeredView } from './architecture-layered.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

beforeAll(() => {
  if (typeof HTMLElement !== 'undefined') {
    HTMLElement.prototype.showPopover = function () {}
    HTMLElement.prototype.hidePopover = function () {}
    Element.prototype.getAnimations = () => []
    Element.prototype.scrollIntoView = function () {}
    Element.prototype.checkVisibility = () => true
    document.elementFromPoint = () => null
    document.elementsFromPoint = () => []
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})

afterEach(() => {
  cleanup()
})

describe('extractArchitectureProjection', () => {
  it('produces deterministic, public-safe 5-layer projection with all 6 boundary rules passing', () => {
    const first = extractArchitectureProjection(REPO_ROOT)
    const second = extractArchitectureProjection(REPO_ROOT)

    const serialized = JSON.stringify(first)
    expect(serialized).toBe(JSON.stringify(second))

    // Compatible module contract for home (1A), entities (2B), and project-doc-site tests
    expect(first.modules.some(m => m.id === 'apps/docs' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.id === 'packages/ontology' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.id === 'docs/ontology/outpatient' && m.status === 'implemented')).toBe(true)
    expect(first.modules.some(m => m.status === 'planned')).toBe(true)

    // 5 layers, edges, and handlerOwnerCounts align with Operation Catalog
    expect(first.layers.map(layer => layer.id)).toEqual(['L1', 'L2', 'L3', 'L4', 'L5'])
    expect(first.edges.length).toBeGreaterThan(10)
    const totalOwnedOps = first.handlerOwnerCounts.reduce((sum, item) => sum + item.count, 0)
    expect(totalOwnedOps).toBe(first.stats.operationCount)
    expect(first.stats.operationCount).toBeGreaterThanOrEqual(200)

    // Excludes .generated/ and prototypes/ from apps/docs subdir stats
    const docsMod = first.modules.find(m => m.id === 'apps/docs')
    expect(docsMod).toBeDefined()
    expect(docsMod!.sourceFiles).toBeGreaterThan(0)
    expect(docsMod!.subdirs.some(sub => sub.path.includes('.generated') || sub.path.includes('prototypes'))).toBe(false)

    // All 6 static boundary & DAG rules pass with 0 violations
    expect(first.boundaryRules).toHaveLength(6)
    for (const rule of first.boundaryRules) {
      expect(rule.passed, `Boundary rule failed: ${rule.id} -> ${rule.violations.join(', ')}`).toBe(true)
      expect(rule.violations).toEqual([])
      expect(rule.scannedFiles).toBeGreaterThan(0)
    }

    // No forbidden local paths or secret leaks in output JSON
    for (const pattern of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(pattern.pattern.test(serialized), `Forbidden pattern leaked: ${pattern.label}`).toBe(false)
    }
  })

  it('rejects node:* imports in platform-agnostic core src/** while exempting packages/ontology/src/node.ts and tests', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'clinmesh-arch-boundary-'))
    try {
      mkdirSync(join(tmpRoot, 'packages/ontology/src'), { recursive: true })
      mkdirSync(join(tmpRoot, 'packages/ontology/tests'), { recursive: true })
      mkdirSync(join(tmpRoot, 'packages/core/src'), { recursive: true })
      writeFileSync(
        join(tmpRoot, 'packages/ontology/package.json'),
        JSON.stringify({ name: '@clinmesh/ontology', dependencies: {} }),
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/core/package.json'),
        JSON.stringify({ name: '@clinmesh/core', dependencies: {} }),
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/ontology/src/node.ts'),
        "import { existsSync } from 'node:fs'\nexport const ok = existsSync\n",
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/ontology/src/ok.test.ts'),
        "import { resolve } from 'node:path'\nexport const p = resolve('.')\n",
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/ontology/tests/helper.ts'),
        "import { readFileSync } from 'node:fs'\nexport const r = readFileSync\n",
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/ontology/src/bad.ts'),
        "import { readFileSync } from 'node:fs'\nexport const leak = readFileSync\n",
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'packages/core/src/bad-core.ts'),
        "import { resolve } from 'node:path'\nexport const leak = resolve\n",
        'utf8',
      )

      const projection = extractArchitectureProjection(tmpRoot)
      const ontologyRule = projection.boundaryRules.find(r => r.id === 'rule-ontology-direction')
      const runtimeRule = projection.boundaryRules.find(r => r.id === 'rule-runtime-isolation')

      expect(ontologyRule?.passed).toBe(false)
      expect(ontologyRule?.violations).toEqual(['packages/ontology/src/bad.ts'])
      expect(runtimeRule?.passed).toBe(false)
      expect(runtimeRule?.violations).toEqual([
        'packages/core/src/bad-core.ts',
        'packages/ontology/src/bad.ts',
      ])
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('ArchitectureLayeredView', () => {
  const projection = extractArchitectureProjection(REPO_ROOT)

  it('renders 5-layer blueprint inside PortalShell, toggles Planned overlay, and inspects node upstream/downstream', async () => {
    const user = userEvent.setup()
    render(<ArchitectureLayeredView data={projection} meta={TEST_META} />)

    // PortalShell frame & guardrail badge
    expect(screen.getByLabelText('ClinMesh 交互投影视图：architecture-layered')).toBeTruthy()
    expect(screen.getByText('6/6 条架构依赖护栏通过 · 0 违规')).toBeTruthy()
    expect(screen.getByText('接入与展示层')).toBeTruthy()
    expect(screen.getByText('持久化与仿真基础设施')).toBeTruthy()

    // Default mode is implemented-only: planned nodes hidden
    expect(screen.getByRole('button', { name: '仅当前已实现' })).toBeTruthy()
    expect(screen.queryByText('2026 Stateless MCP')).toBeNull()

    // Default inspector shows packages/contracts with handlerOwner breakdown & Entity Hub link
    const contractsDetail = screen.getByRole('region', { name: '架构节点详情：packages/contracts' })
    expect(within(contractsDetail).getByText(/handlerOwner 归属分布/)).toBeTruthy()
    expect(within(contractsDetail).getByText(/源码目录统计/)).toBeTruthy()
    const entityHubLink = within(contractsDetail).getByRole('link', { name: /实体枢纽反链/ })
    expect(entityHubLink.getAttribute('href')).toBe('/docs/entities?entity=mod%3Apackages%2Fcontracts')
    const sourceLink = within(contractsDetail).getByRole('link', { name: /packages\/contracts\/package\.json/ })
    expect(sourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)

    // Toggle Planned overlay on -> planned nodes appear and can be inspected
    await user.click(screen.getByRole('button', { name: /叠加路线图（Planned）/ }))
    const mcpNodeBtn = screen.getByRole('button', { name: /2026 Stateless MCP/ })
    expect(mcpNodeBtn).toBeTruthy()
    await user.click(mcpNodeBtn)
    expect(screen.getByRole('region', { name: '架构节点详情：2026 Stateless MCP' })).toBeTruthy()

    // Toggle back to implemented-only -> planned nodes hidden and selection falls back cleanly
    await user.click(screen.getByRole('button', { name: '仅当前已实现' }))
    expect(screen.queryByText('2026 Stateless MCP')).toBeNull()
    expect(screen.getByRole('region', { name: '架构节点详情：packages/contracts' })).toBeTruthy()

    // Click apps/web node in L1 stratum -> inspect upstream dependencies and jump to packages/ui
    const l1Group = screen.getByRole('group', { name: 'L1 接入与展示层' })
    await user.click(within(l1Group).getByRole('button', { name: /apps\/web/ }))
    const webDetail = screen.getByRole('region', { name: '架构节点详情：apps/web' })
    expect(within(webDetail).getByText(/依赖上游（6）/)).toBeTruthy()
    expect(within(webDetail).getByText('apps/web/src/features/outpatient')).toBeTruthy()

    await user.click(within(webDetail).getByRole('button', { name: '跳转到上游依赖 packages/ui' }))
    expect(screen.getByRole('region', { name: '架构节点详情：packages/ui' })).toBeTruthy()

    // Highlight boundary guardrail in cross-section and clear it
    await user.click(screen.getByRole('button', { name: /高亮护栏：contracts 零平台与零上游包依赖/ }))
    expect(screen.getByText(/正在高亮护栏覆盖范围：/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '清除规则高亮' }))
    expect(screen.queryByText(/正在高亮护栏覆盖范围：/)).toBeNull()

    // Switch edge mode to show all crossing lines
    await user.click(screen.getByRole('radio', { name: '显示全部穿越线' }))
    expect(screen.getByRole('radio', { name: '显示全部穿越线' }).getAttribute('aria-checked')).toBe('true')
  })
})
