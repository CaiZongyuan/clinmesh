import { createContext, useContext, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/node'
import { projectClinMeshOntology } from '@clinmesh/ontology/projection'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
} from '../../../public-manifest.ts'
import { extractArchitectureProjection } from '../../../scripts/extractors/extract-architecture.ts'
import { extractDecisionsProjection } from '../../../scripts/extractors/extract-decisions.ts'
import {
  buildEntityHubGraph,
  compactEntityHub,
  extractEntityHubProjection,
  type HubEntityKind,
  type HubEntityRecord,
} from '../../../scripts/extractors/extract-entities.ts'
import { extractGlossariesProjection } from '../../../scripts/extractors/extract-glossaries.ts'
import { extractOperationsProjection } from '../../../scripts/extractors/extract-operations.ts'
import { decodeEntityHub } from '../../lib/entity-hub.ts'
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
import { EntityHubView } from './entity-hub.tsx'

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const repoRoot = resolve(import.meta.dirname, '../../../../..')
const ontologyDir = resolve(repoRoot, 'docs/ontology/outpatient')
const loadedOntology = loadClinMeshOntologyPackage(ontologyDir)
const outpatientProjection = projectClinMeshOntology(
  loadedOntology.suite,
  loadedOntology.bindings,
  hisOperationCatalog,
  loadedOntology.actionFixtures,
)
const glossaryProjection = extractGlossariesProjection(repoRoot, outpatientProjection)
const operationsProjection = extractOperationsProjection(repoRoot, outpatientProjection)
const architectureProjection = extractArchitectureProjection(repoRoot)
const decisionsProjection = extractDecisionsProjection(repoRoot)

const entityHubInput = {
  glossaries: glossaryProjection,
  ontology: outpatientProjection,
  operations: operationsProjection,
  architecture: architectureProjection,
  decisions: decisionsProjection,
} as const

const entityHubProjection = buildEntityHubGraph(entityHubInput)
const viewIds = new Set([
  ...entityHubProjection.featuredHubIds,
  'term:encounter',
  'adr:2026-11-29-interactive-docs-ontology-portal',
  ...Object.keys(entityHubProjection.stats.countsByKind).map(kind =>
    entityHubProjection.entities.find(entity => entity.kind === kind)!.id,
  ),
])
const viewEntities = entityHubProjection.entities.filter(entity => viewIds.has(entity.id))
const viewRelations = entityHubProjection.relations.filter(edge => viewIds.has(edge.source) && viewIds.has(edge.target))
const countsByKind = { ...entityHubProjection.stats.countsByKind }
for (const kind of Object.keys(countsByKind) as HubEntityKind[]) {
  countsByKind[kind] = viewEntities.filter(entity => entity.kind === kind).length
}
const viewProjection = compactEntityHub({
  entities: viewEntities,
  relations: viewRelations,
  featuredHubIds: entityHubProjection.featuredHubIds,
  stats: { totalEntities: viewEntities.length, totalRelations: viewRelations.length, countsByKind },
})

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
  window.history.replaceState(null, '', '/docs/entities')
})

describe('extractEntityHubProjection', () => {
  it('restores every entity and ordered edge after a compact JSON round trip', () => {
    const json = JSON.stringify(extractEntityHubProjection(entityHubInput))
    expect(decodeEntityHub(JSON.parse(json))).toStrictEqual(entityHubProjection)
  })

  it('omits keywords already represented by the entity domain', () => {
    for (const entity of entityHubProjection.entities) {
      if (entity.domain !== undefined) expect(entity.keywords ?? [], entity.id).not.toContain(entity.domain)
    }
  })

  it('deterministically aggregates >= 500 entities across all 8 kinds with compact payload and zero leaks', () => {
    const first = extractEntityHubProjection(entityHubInput)
    const second = extractEntityHubProjection(entityHubInput)

    const firstJson = JSON.stringify(first)
    expect(firstJson).toBe(JSON.stringify(second))
    expect('enhancedDocs' in first).toBe(false)

    // Compact JSON payload stays under 900 KB (~100 KB gzipped, lazy-loaded only on /docs/entities)
    const byteLength = Buffer.byteLength(firstJson, 'utf8')
    expect(byteLength).toBeLessThan(900 * 1024)

    // Volume & 8-kind coverage
    expect(first.stats.totalEntities).toBeGreaterThanOrEqual(500)
    expect(first.entities.length).toBe(first.stats.totalEntities)
    expect(first.relations.length).toBe(first.stats.totalRelations)
    expect(first.stats.totalRelations).toBeGreaterThan(500)

    const allKinds: readonly HubEntityKind[] = [
      'object',
      'term',
      'action',
      'rule',
      'operation',
      'module',
      'adr',
      'doc',
    ]
    for (const kind of allKinds) {
      expect(first.stats.countsByKind[kind], `kind ${kind} should be populated`).toBeGreaterThan(0)
    }
    expect(first.stats.countsByKind.object).toBe(19)
    expect(first.stats.countsByKind.action).toBe(47)
    expect(first.stats.countsByKind.rule).toBe(15)
    expect(first.stats.countsByKind.term).toBeGreaterThanOrEqual(120)
    expect(first.stats.countsByKind.operation).toBeGreaterThanOrEqual(220)
    expect(first.stats.countsByKind.adr).toBe(decisionsProjection.decisions.length)

    // 8 curated ADRs are merged onto `adr:` entities rather than duplicated as `doc:` entities
    const curatedAdrPages = PUBLIC_DOC_PAGES.filter(p => p.source.startsWith('docs/decisions/'))
    const docEntities = first.entities.filter(e => e.kind === 'doc')
    expect(docEntities.some(e => e.sourcePath?.startsWith('docs/decisions/') === true)).toBe(false)
    const curatedAdrEntities = first.entities.filter(
      e => e.kind === 'adr' && e.detail?.curatedDocRoute !== undefined,
    )
    expect(curatedAdrEntities.length).toBe(curatedAdrPages.length)

    // All entity IDs unique and all relation endpoints resolve to real entities
    const entityIds = new Set(first.entities.map(e => e.id))
    expect(entityIds.size).toBe(first.entities.length)
    for (const edge of decodeEntityHub(first).relations) {
      expect(entityIds.has(edge.source), `dangling source: ${edge.source}`).toBe(true)
      expect(entityIds.has(edge.target), `dangling target: ${edge.target}`).toBe(true)
      expect(edge.source).not.toBe(edge.target)
    }

    // Direct official view deep links across all 8 entity kinds (no `/clinmesh/` or `/prototype/`)
    const byId = new Map(first.entities.map(e => [e.id, e]))
    expect(byId.get('term:command')?.portalRoute).toBe('/docs/glossary?term=command')
    expect(byId.get('obj:AGG-ENCOUNTER')?.portalRoute).toBe('/ontology/?object=AGG-ENCOUNTER')
    expect(byId.get('obj:AGG-CARE-PLAN')?.portalRoute).toBe('/ontology/?object=AGG-CARE-PLAN')
    expect(byId.get('obj:AGG-CARE-WORK-ITEM')?.portalRoute).toBe('/ontology/?object=AGG-CARE-WORK-ITEM')
    expect(byId.get('op:encounter.complete')?.portalRoute).toBe('/agent/operations?op=encounter.complete')
    expect(byId.get('mod:apps/server')?.portalRoute).toBe('/architecture/?module=apps%2Fserver')
    expect(byId.get('rule:RULE-COMPLETION-SEVEN-GATES')?.portalRoute).toBe('/ontology/models')
    expect(byId.get('doc:architecture-outpatient-workflows')?.portalRoute).toBe('/architecture/outpatient-workflows')
    const curatedAdr = byId.get('adr:2026-11-29-interactive-docs-ontology-portal')
    expect(curatedAdr?.portalRoute).toBe('/architecture/decisions/?adr=2026-11-29-interactive-docs-ontology-portal')
    expect(curatedAdr?.detail?.curatedDocRoute).toBe('/architecture/decisions/interactive-docs-ontology-portal')

    // Action with playground fixture links straight into ActionPlayground
    const actionWithFixture = first.entities.find(
      e => e.kind === 'action' && e.portalRoute.startsWith('/ontology/actions?fixture='),
    )
    expect(actionWithFixture).toBeDefined()

    // Strict public security boundary: zero `proposed/` / `rejected/`, zero forbidden prefixes or patterns
    for (const entity of first.entities) {
      expect(entity.portalRoute.startsWith('/')).toBe(true)
      expect(entity.portalRoute.startsWith('/clinmesh/')).toBe(false)
      expect(entity.portalRoute).not.toContain('/prototype/')
      if (entity.sourcePath !== undefined) {
        expect(isForbiddenPublicSource(entity.sourcePath), `forbidden sourcePath: ${entity.sourcePath}`).toBe(false)
        expect(entity.sourcePath).not.toContain('proposed/')
        expect(entity.sourcePath).not.toContain('rejected/')
      }
    }
    expect(firstJson).not.toContain('docs/decisions/proposed/')
    expect(firstJson).not.toContain('docs/decisions/rejected/')
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(firstJson), `Forbidden output leaked: ${rule.label}`).toBe(false)
    }
  })
})

describe('EntityHubView', () => {
  it('finds domain metadata after redundant domain keywords are omitted', async () => {
    const user = userEvent.setup()
    const entity: HubEntityRecord = { id: 'adr:domain-probe', kind: 'adr', title: '独立域索引', summary: '按实体域检索', badges: [],
      domain: 'architecture', portalRoute: '/architecture/decisions/' }
    render(<MemoryRouter><EntityHubView meta={TEST_META} data={{ entities: [entity], relations: [], featuredHubIds: [entity.id],
      stats: { totalEntities: 1, totalRelations: 0, countsByKind: { object: 0, term: 0, action: 0, rule: 0, operation: 0, module: 0, adr: 1, doc: 0 } },
    }} /></MemoryRouter>)
    await user.type(screen.getByLabelText('筛选索引树实体'), 'architecture')
    expect(within(screen.getByRole('tree', { name: '按层级组织的统一实体目录树' })).getByText(entity.title)).toBeTruthy()
  })

  it('renders PortalShell, default core entity, outlink/backlink navigation with Breadcrumb history, and sidebar filtering', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <EntityHubView data={viewProjection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // Outer PortalShell frame
    const shell = document.querySelector<HTMLElement>('[data-portal-view="entity-hub"]')
    expect(shell).not.toBeNull()
    expect(shell?.getAttribute('aria-label')).toBe('ClinMesh 交互投影视图：entity-hub')

    // Defaults to core entity `obj:AGG-ENCOUNTER`
    const detailRegion = screen.getByRole('region', { name: /实体详情：门诊就诊 \(Encounter\)/ })
    expect(detailRegion.getAttribute('data-entity-id')).toBe('obj:AGG-ENCOUNTER')
    expect(within(detailRegion).getByRole('link', { name: /在本体视图中查看/ }).getAttribute('href')).toBe(
      '/ontology/?object=AGG-ENCOUNTER',
    )
    // One-hop SVG mini-graph rendered for center entity
    expect(screen.getByRole('img', { name: /门诊就诊 \(Encounter\) 的局部一跳关系图/ })).toBeTruthy()
    expect(screen.getByText('第 1 跳')).toBeTruthy()

    // Click an outgoing link card (`term:encounter` via defined_by_term) -> switches center & advances Breadcrumb
    const outTermBtn = screen.getByRole('button', { name: /切换到出链实体：Encounter \(term:encounter\)/ })
    await user.click(outTermBtn)

    const termRegion = screen.getByRole('region', { name: '实体详情：Encounter' })
    expect(termRegion.getAttribute('data-entity-id')).toBe('term:encounter')
    expect(within(termRegion).getByRole('link', { name: /在词典中查看/ }).getAttribute('href')).toBe(
      '/docs/glossary?term=encounter',
    )
    expect(screen.getByText('第 2 跳')).toBeTruthy()
    expect(window.location.search).toBe('?entity=term%3Aencounter')

    // Switch to Backlinks tab and navigate via a backlink card
    const backlinksTab = screen.getByRole('tab', { name: /反链 · 被谁引用/ })
    await user.click(backlinksTab)
    const backlinkButtons = screen.getAllByRole('button', { name: /^切换到反链实体：/ })
    expect(backlinkButtons.length).toBeGreaterThan(0)
    await user.click(backlinkButtons[0]!)
    expect(screen.getByText('第 3 跳')).toBeTruthy()

    // Click "回退" button -> steps back to `term:encounter` (第 2 跳)
    const backBtn = screen.getByRole('button', { name: '返回上一个探索实体' })
    await user.click(backBtn)
    expect(screen.getByRole('region', { name: '实体详情：Encounter' })).toBeTruthy()
    expect(screen.getByText('第 2 跳')).toBeTruthy()
    expect(window.location.search).toBe('?entity=term%3Aencounter')

    // Sidebar kind filter + search narrows directory tree and switches center entity
    const opFilterChip = screen.getByRole('button', { name: '按类型筛选：Operation 契约' })
    await user.click(opFilterChip)
    expect(opFilterChip.getAttribute('aria-pressed')).toBe('true')

    const searchInput = screen.getByLabelText('筛选索引树实体')
    await user.click(searchInput)
    await user.paste('encounter.complete')

    const tree = screen.getByRole('tree', { name: '按层级组织的统一实体目录树' })
    const opLabel = within(tree).getByText('encounter.complete')
    await user.click(opLabel)

    const opRegion = screen.getByRole('region', { name: '实体详情：encounter.complete' })
    expect(opRegion.getAttribute('data-entity-id')).toBe('op:encounter.complete')
    expect(within(opRegion).getByRole('link', { name: /在 Operation 目录中查看/ }).getAttribute('href')).toBe(
      '/agent/operations?op=encounter.complete',
    )
    expect(window.location.search).toBe('?entity=op%3Aencounter.complete')
  })

  it('restores ?entity= URL deep link on mount including curated ADR dual links', () => {
    window.history.replaceState(
      null,
      '',
      '/docs/entities?entity=adr%3A2026-11-29-interactive-docs-ontology-portal',
    )

    render(
      <MemoryRouter>
        <EntityHubView data={viewProjection} meta={TEST_META} />
      </MemoryRouter>,
    )

    const adrRegion = screen.getByRole('region', {
      name: /实体详情：唯一事实源、多上下文词表与交互门户架构/,
    })
    expect(adrRegion.getAttribute('data-entity-id')).toBe('adr:2026-11-29-interactive-docs-ontology-portal')
    expect(within(adrRegion).getByRole('link', { name: /在决策时间线中查看/ }).getAttribute('href')).toBe(
      '/architecture/decisions/?adr=2026-11-29-interactive-docs-ontology-portal',
    )
    expect(within(adrRegion).getByRole('link', { name: /阅读精选全文/ }).getAttribute('href')).toBe(
      '/architecture/decisions/interactive-docs-ontology-portal',
    )
    expect(screen.getByText('第 1 跳')).toBeTruthy()
  })
})
