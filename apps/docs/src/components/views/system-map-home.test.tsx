import { createContext, useContext, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/node'
import { projectClinMeshOntology } from '@clinmesh/ontology/projection'
import { FORBIDDEN_OUTPUT_PATTERNS, isForbiddenPublicSource } from '../../../public-manifest.ts'
import { extractArchitectureProjection } from '../../../scripts/extractors/extract-architecture.ts'
import { extractDocSources } from '../../../scripts/extractors/extract-doc-sources.ts'
import { extractGlossariesProjection } from '../../../scripts/extractors/extract-glossaries.ts'
import { extractSystemMapHomeProjection } from '../../../scripts/extractors/extract-home.ts'
import type { PortalBuildMeta } from '../source-link.tsx'

const MockRouterContext = createContext<boolean>(false)

vi.mock('@rspress/core/runtime', () => ({
  MemoryRouter: ({ children }: { readonly children?: ReactNode }) => (
    <MockRouterContext.Provider value={true}>{children}</MockRouterContext.Provider>
  ),
  useInRouterContext: () => useContext(MockRouterContext),
  Link: ({
    to,
    className,
    title,
    children,
  }: {
    readonly to: string
    readonly className?: string
    readonly title?: string
    readonly children?: ReactNode
  }) => (
    <a className={className} href={to} title={title}>
      {children}
    </a>
  ),
}))

import { MemoryRouter } from '@rspress/core/runtime'
import { SystemMapHome } from './system-map-home.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const docSources = extractDocSources(REPO_ROOT)
const architectureProjection = extractArchitectureProjection(REPO_ROOT)
const loadedOntology = loadClinMeshOntologyPackage(resolve(REPO_ROOT, 'docs/ontology/outpatient'))
const outpatientProjection = projectClinMeshOntology(
  loadedOntology.suite,
  loadedOntology.bindings,
  hisOperationCatalog,
  loadedOntology.actionFixtures,
)
const glossaryProjection = extractGlossariesProjection(REPO_ROOT, outpatientProjection)

const riskCounts = hisOperationCatalog.reduce(
  (acc, op) => {
    if (op.risk === 'read') acc.read += 1
    else if (op.risk === 'write') acc.write += 1
    else acc.highRiskWrite += 1
    return acc
  },
  { read: 0, write: 0, highRiskWrite: 0 },
)

const extractorInput = {
  docSources,
  architecture: architectureProjection,
  ontology: outpatientProjection,
  glossaries: glossaryProjection,
  totalOperations: hisOperationCatalog.length,
  byRisk: riskCounts,
}

const homeProjection = extractSystemMapHomeProjection(extractorInput)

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
  window.history.replaceState(null, '', '/docs/')
})

describe('extractSystemMapHomeProjection', () => {
  it('deterministically extracts a compact (<60 KB), public-safe 1A projection with real modules, objects, workflow, and navTree', () => {
    const first = extractSystemMapHomeProjection(extractorInput)
    const second = extractSystemMapHomeProjection(extractorInput)

    const serialized = JSON.stringify(first)
    expect(serialized).toBe(JSON.stringify(second))

    // Compact payload budget (< 60 KB) and strictly pruned of B/C/D prototype bloat
    const byteSize = Buffer.byteLength(serialized, 'utf8')
    expect(byteSize).toBeLessThan(60 * 1024)
    expect('operations' in first).toBe(false)
    expect('checkCommands' in first).toBe(false)
    expect('archTasks' in first).toBe(false)
    expect('systemDomains' in first).toBe(false)

    // Real product orientation & 5 architectural principles from docs/PRODUCT.md
    expect(first.product.what).toContain('ClinMesh')
    expect(first.product.notWhat).toContain('不是生产医院信息平台')
    expect(first.product.principles).toHaveLength(5)

    // Real architecture modules, 4 apps/server sub-pillars, and 15 ontology objects
    expect(first.blocks.some(b => b.id === 'apps/server' && b.status === 'implemented')).toBe(true)
    expect(first.blocks.some(b => b.id === 'apps/web' && b.status === 'implemented')).toBe(true)
    expect(first.blocks.some(b => b.id === 'packages/contracts' && b.operationCount === hisOperationCatalog.length)).toBe(true)
    expect(first.blocks.some(b => b.id === 'docs/ontology/outpatient' && b.layer === 'data')).toBe(true)
    expect(first.blocks.some(b => b.status === 'planned')).toBe(true)
    expect(first.serverPillars).toHaveLength(4)

    expect(first.objects).toHaveLength(15)
    expect(first.rules.length).toBeGreaterThanOrEqual(8)
    expect(first.workflow.swimlanes).toHaveLength(6)
    expect(first.workflow.steps.length).toBeGreaterThanOrEqual(20)

    // Full portal navTree covers all 6 sections and every block/pillar route resolves cleanly
    expect(first.navTree.map(group => group.nav)).toEqual([
      'docs',
      'workflows',
      'ontology',
      'architecture',
      'ui',
      'agent',
    ])
    const allNavUrls = new Set(first.navTree.flatMap(group => group.items.map(item => item.url)))
    expect(allNavUrls.size).toBe(first.metrics.totalPageCount)
    expect(first.metrics.totalPageCount).toBe(
      first.metrics.publicDocCount + first.metrics.interactiveViewCount,
    )
    for (const block of first.blocks) {
      expect(allNavUrls.has(block.docRoute), `Missing docRoute: ${block.docRoute}`).toBe(true)
      for (const route of block.extraDocRoutes) {
        expect(allNavUrls.has(route), `Missing extraDocRoute: ${route}`).toBe(true)
      }
      for (const src of block.sourcePaths) {
        expect(isForbiddenPublicSource(src)).toBe(false)
      }
    }
    for (const pillar of first.serverPillars) {
      expect(allNavUrls.has(pillar.docRoute), `Missing pillar docRoute: ${pillar.docRoute}`).toBe(true)
      for (const route of pillar.extraDocRoutes) {
        expect(allNavUrls.has(route), `Missing pillar extraDocRoute: ${route}`).toBe(true)
      }
    }

    // Strict public security boundary & zero prototype leakage
    for (const pillar of first.serverPillars) {
      for (const src of pillar.sourcePaths) expect(isForbiddenPublicSource(src)).toBe(false)
    }
    for (const obj of first.objects) {
      for (const src of obj.sourcePaths) expect(isForbiddenPublicSource(src)).toBe(false)
    }
    for (const rule of first.rules) {
      for (const src of rule.sourcePaths) expect(isForbiddenPublicSource(src)).toBe(false)
    }
    for (const pattern of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(pattern.pattern.test(serialized), `Forbidden pattern leaked: ${pattern.label}`).toBe(false)
    }
    expect(serialized).not.toContain('/prototype/')
    expect(serialized).not.toContain('PROTOTYPE')
  })
})

describe('SystemMapHome', () => {
  it('renders PortalShell, metrics, principles, switches layers/outpatient modes, syncs inspector tabs, and opens directory Drawer', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <SystemMapHome data={homeProjection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // PortalShell frame & docs/PRODUCT.md provenance
    const shell = document.querySelector<HTMLElement>('[data-portal-view="docs-system-map"]')
    expect(shell).not.toBeNull()
    expect(shell?.getAttribute('aria-label')).toBe('ClinMesh 交互投影视图：docs-system-map')

    // Orientation strip & live metrics
    expect(screen.getByText(/是什么：ClinMesh 是面向 Agent 的中国公立医院仿真 HIS/)).toBeTruthy()
    expect(screen.getByText(/不是什么：ClinMesh 不是生产医院信息平台/)).toBeTruthy()

    const metricsList = screen.getByRole('list', { name: '系统权威规模指标' })
    expect(within(metricsList).getByText(String(homeProjection.metrics.objectCount))).toBeTruthy()
    expect(within(metricsList).getByText(String(homeProjection.metrics.operationCount))).toBeTruthy()
    expect(within(metricsList).getByText(String(homeProjection.metrics.totalPageCount))).toBeTruthy()
    expect(within(metricsList).getByRole('link', { name: /领域词表词条/ }).getAttribute('href')).toBe('/docs/glossary')

    // Default inspector shows apps/server with Operation Catalog summary & Entity Hub deep link
    const serverInspector = screen.getByRole('region', { name: '检查器：apps/server' })
    expect(within(serverInspector).getByText(/Operation Catalog 归属分布/)).toBeTruthy()
    expect(within(serverInspector).getByRole('link', { name: /实体反链/ }).getAttribute('href')).toBe(
      '/docs/entities?entity=mod%3Aapps%2Fserver',
    )
    expect(within(serverInspector).getByRole('link', { name: '评测轨迹' }).getAttribute('href')).toBe('/agent/traces')
    expect(within(serverInspector).getByRole('link', { name: 'UI 组件台' }).getAttribute('href')).toBe('/ui/')

    // Click apps/server sub-pillar CommandExecutor -> updates inspector & links to command mechanism
    const commandPillarBtn = document.querySelector<HTMLButtonElement>('[data-map-block="server:command"]')!
    await user.click(commandPillarBtn)
    const cmdInspector = screen.getByRole('region', { name: '检查器：CommandExecutor · 事务与幂等内核' })
    expect(within(cmdInspector).getByRole('link', { name: /打开权威文档/ }).getAttribute('href')).toBe(
      '/architecture/mechanisms/command-pipeline',
    )

    // Click apps/web block -> inspect M1 objects tab & upstream/downstream deps tab
    const webBlockBtn = document.querySelector<HTMLButtonElement>('[data-map-block="apps/web"]')!
    await user.click(webBlockBtn)
    const webInspector = screen.getByRole('region', { name: '检查器：apps/web' })

    await user.click(within(webInspector).getByRole('tab', { name: /对象与规则/ }))
    const encounterObjLink = within(webInspector).getByRole('link', { name: /Encounter/ })
    expect(encounterObjLink.getAttribute('href')).toBe('/ontology/?object=AGG-ENCOUNTER')

    await user.click(within(webInspector).getByRole('tab', { name: '上下游与源码' }))
    await user.click(within(webInspector).getByRole('button', { name: '跳转到上游依赖 packages/ui' }))
    expect(screen.getByRole('region', { name: '检查器：packages/ui' })).toBeTruthy()

    // Toggle Planned overlay on -> planned node appears, can be inspected, and resets cleanly when turned off
    await user.click(screen.getByRole('button', { name: '+ 叠加 Planned 演进节点' }))
    const plannedBtn = document.querySelector<HTMLButtonElement>('[data-map-block="planned/stateless-mcp"]')!
    expect(plannedBtn).not.toBeNull()
    await user.click(plannedBtn)
    expect(screen.getByRole('region', { name: /检查器：2026 Stateless MCP/ })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '已叠加 Planned 规划节点' }))
    expect(document.querySelector('[data-map-block="planned/stateless-mcp"]')).toBeNull()
    expect(screen.getByRole('region', { name: '检查器：apps/server' })).toBeTruthy()

    // Switch SegmentedControl to Outpatient Primary Workflow mode (6 swimlanes + steps)
    await user.click(screen.getByRole('radio', { name: /门诊业务主干/ }))
    expect(screen.getByRole('group', { name: '泳道：门诊挂号员岗位' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '泳道：门诊药师岗位' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '主链路关键门禁与分流节点' })).toBeTruthy()

    // Click a workflow step -> right inspector updates with Operation contract metadata & deep link
    const regStepBtn = document.querySelector<HTMLButtonElement>('[data-map-step="ACT-REG-START"]')!
    await user.click(regStepBtn)
    const stepInspector = screen.getByRole('region', { name: '检查器：挂号员发起现场挂号开诊' })
    await user.click(within(stepInspector).getByRole('tab', { name: '文档与入口' }))
    const opLink = within(stepInspector).getByRole('link', { name: 'registration.synthetic-case.start' })
    expect(opLink.getAttribute('href')).toBe('/agent/operations?op=registration.synthetic-case.start')

    // Open full portal directory Drawer + Tree
    const drawerTrigger = screen.getByRole('button', {
      name: `打开全站文档目录树（共 ${homeProjection.metrics.totalPageCount} 页）`,
    })
    await user.click(drawerTrigger)
    expect(screen.getByText('公开文档与交互门户目录')).toBeTruthy()
    const navTree = screen.getByRole('tree', { name: 'ClinMesh 全站公开文档目录' })
    expect(within(navTree).getByRole('link', { name: /产品定位与架构概览/ }).getAttribute('href')).toBe(
      '/docs/overview',
    )
    expect(within(navTree).getByRole('link', { name: /演进路线图/ }).getAttribute('href')).toBe(
      '/docs/roadmap',
    )

    // 4-role developer reading paths render inside SystemMapHome via PortalLink
    const roleSection = screen.getByRole('region', { name: '按角色快速开始' })
    expect(within(roleSection).getByText('新加入开发者')).toBeTruthy()
    expect(within(roleSection).getByText('产品与临床协作人员')).toBeTruthy()
    expect(within(roleSection).getByText('前端开发者')).toBeTruthy()
    expect(within(roleSection).getByText('后端与 Agent 维护者')).toBeTruthy()
    expect(within(roleSection).getByRole('link', { name: '产品与架构概览' }).getAttribute('href')).toBe('/docs/overview')
    expect(within(roleSection).getByRole('link', { name: '现场普通门诊工作流' }).getAttribute('href')).toBe('/workflows/')
    expect(within(roleSection).getByRole('link', { name: '临床 UI 设计合同' }).getAttribute('href')).toBe('/ui/design')
    expect(within(roleSection).getByRole('link', { name: 'Agent 接入与工程规范' }).getAttribute('href')).toBe('/agent/')
  })
})
