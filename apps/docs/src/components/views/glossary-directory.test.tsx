import { createContext, useContext, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/node'
import { projectClinMeshOntology } from '@clinmesh/ontology/projection'
import { FORBIDDEN_OUTPUT_PATTERNS, isForbiddenPublicSource } from '../../../public-manifest.ts'
import { extractGlossariesProjection } from '../../../scripts/extractors/extract-glossaries.ts'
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
import { GlossaryDirectory } from './glossary-directory.tsx'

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
const viewSeeds = glossaryProjection.terms.filter(term =>
  ['encounter', 'encounter-completion', 'case-truth'].includes(term.id)
  || glossaryProjection.contexts.some(context =>
    glossaryProjection.terms.find(candidate => candidate.context === context.id)?.id === term.id,
  ),
)
const viewIds = new Set(viewSeeds.flatMap(term => [
  term.id, ...term.refs, ...term.avoid.flatMap(item => item.termId === undefined ? [] : [item.termId]),
]))
const viewTerms = glossaryProjection.terms.filter(term => viewIds.has(term.id))
const viewEdges = glossaryProjection.edges.filter(edge => viewIds.has(edge.source) && viewIds.has(edge.target))
const viewContextById = new Map(viewTerms.map(term => [term.id, term.context]))
const viewProjection: typeof glossaryProjection = {
  ...glossaryProjection,
  terms: viewTerms,
  edges: viewEdges,
  contexts: glossaryProjection.contexts.map(context => ({
    ...context,
    termCount: viewTerms.filter(term => term.context === context.id).length,
    sections: context.sections.map(section => ({
      ...section, termIds: section.termIds.filter(id => viewIds.has(id)),
    })).filter(section => section.termIds.length > 0),
  })),
  relations: glossaryProjection.relations.map(relation => ({
    ...relation, termIds: relation.termIds.filter(id => viewIds.has(id)),
  })).filter(relation => relation.termIds.length > 1),
  stats: {
    ...glossaryProjection.stats,
    totalTerms: viewTerms.length,
    totalEdges: viewEdges.length,
    crossContextTermCount: new Set(viewEdges.filter(edge =>
      viewContextById.get(edge.source) !== viewContextById.get(edge.target),
    ).flatMap(edge => [edge.source, edge.target])).size,
    confusableTermCount: viewTerms.filter(term => term.avoid.some(item =>
      item.termId !== undefined && viewIds.has(item.termId),
    )).length,
    avoidTermCount: viewTerms.filter(term => term.avoid.length > 0).length,
    ontologyBoundCount: viewTerms.filter(term => term.ontology !== undefined).length,
  },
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
  window.history.replaceState(null, '', '/docs/glossary')
})

describe('extractGlossariesProjection', () => {
  it('deterministically extracts >= 120 terms across all 4 contexts with strict public allowlist', () => {
    const first = extractGlossariesProjection(repoRoot, outpatientProjection)
    const second = extractGlossariesProjection(repoRoot, outpatientProjection)

    const firstJson = JSON.stringify(first)
    expect(firstJson).toBe(JSON.stringify(second))
    expect('passages' in first).toBe(false)

    // Four bounded contexts with canonical routes
    expect(first.contexts.map(ctx => ctx.id)).toEqual(['clinical-his', 'data-governance', 'simulation', 'system-agent'])
    expect(first.contexts.map(ctx => ctx.route)).toEqual([
      '/docs/glossary-clinical-his',
      '/docs/glossary-data-governance',
      '/docs/glossary-simulation',
      '/docs/glossary-system-agent',
    ])

    // Term volume & non-empty per context
    expect(first.terms.length).toBeGreaterThanOrEqual(120)
    for (const ctx of first.contexts) {
      expect(ctx.termCount).toBeGreaterThanOrEqual(20)
    }

    // Ontology binding wired directly from passed-in projection
    const encounter = first.terms.find(t => t.id === 'encounter')
    expect(encounter?.ontology?.id).toBe('AGG-ENCOUNTER')
    const patientIdentity = first.terms.find(t => t.id === 'patient-identity')
    expect(patientIdentity?.ontology?.id).toBe('AGG-PATIENT')
    const consultation = first.terms.find(t => t.id === 'consultation-record')
    expect(consultation?.ontology?.id).toBe('AGG-CONSULTATION')
    expect(first.stats.ontologyBoundCount).toBeGreaterThanOrEqual(10)

    // Strict public security boundary: no forbidden paths or forbidden output patterns
    for (const file of first.files) {
      expect(isForbiddenPublicSource(file.path)).toBe(false)
    }
    for (const term of first.terms) {
      for (const bl of term.backlinks) {
        expect(isForbiddenPublicSource(bl.path)).toBe(false)
      }
    }
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(firstJson), `Forbidden output leaked: ${rule.label}`).toBe(false)
    }
  })

  it('works cleanly even when ontology argument is omitted', () => {
    const standalone = extractGlossariesProjection(repoRoot)
    expect(standalone.terms.length).toBe(glossaryProjection.terms.length)
    expect(standalone.contexts).toHaveLength(4)
  })
})

describe('GlossaryDirectory', () => {
  it('renders PortalShell, 4-context routes, search filtering, term jumping with back-stack, and switch filters', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <GlossaryDirectory data={viewProjection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // PortalShell frame & original glossary Markdown routes
    const shell = document.querySelector<HTMLElement>('[data-portal-view="glossary-directory"]')
    expect(shell).not.toBeNull()
    expect(shell?.getAttribute('aria-label')).toBe('ClinMesh 交互投影视图：glossary-directory')

    const topNav = document.querySelector<HTMLElement>('nav[aria-label="词表全景与原词表入口"]')!
    expect(within(topNav).getByRole('link', { name: '医院业务' }).getAttribute('href')).toBe('/docs/glossary-clinical-his')
    expect(within(topNav).getByRole('link', { name: '数据治理' }).getAttribute('href')).toBe('/docs/glossary-data-governance')
    expect(within(topNav).getByRole('link', { name: '仿真评测' }).getAttribute('href')).toBe('/docs/glossary-simulation')
    expect(within(topNav).getByRole('link', { name: '系统智能体' }).getAttribute('href')).toBe('/docs/glossary-system-agent')

    const toolbar = document.querySelector<HTMLElement>('[data-slot="glossary-toolbar"]')!
    expect(within(toolbar).getByText(`${viewProjection.terms.length} / ${viewProjection.terms.length} 词条`)).toBeTruthy()

    const filters = document.querySelector<HTMLElement>('[data-slot="glossary-filters"]')!

    // Search for a specific term and inspect Avoid strip + Entity Hub link + collapsible backlinks
    const searchInput = within(filters).getByLabelText('搜索术语、定义或反模式')
    await user.click(searchInput)
    await user.paste('Encounter Completion')

    const completionCard = document.querySelector<HTMLElement>('[data-term-id="encounter-completion"]')
    expect(completionCard).not.toBeNull()
    expect(within(completionCard!).getByText('别这么叫')).toBeTruthy()
    expect(within(completionCard!).getByRole('link', { name: '实体枢纽' }).getAttribute('href')).toBe(
      '/docs/entities?entity=term%3Aencounter-completion',
    )

    // Expand collapsible backlinks drawer inside Encounter Completion card
    const backlinkToggle = within(completionCard!).getByRole('button', {
      name: /展开 Encounter Completion 的文档与本体反链/,
    })
    await user.click(backlinkToggle)
    expect(within(completionCard!).getByText('公开文档与门诊本体引用位置')).toBeTruthy()

    // Click inline term mention "Encounter" inside Encounter Completion's definition -> relaxes search, jumps, updates ?term=
    const jumpToEncounterBtn = within(completionCard!).getByRole('button', {
      name: /跳转到术语 Encounter/,
    })
    await user.click(jumpToEncounterBtn)

    expect(window.location.search).toBe('?term=encounter')
    const encounterCard = document.querySelector<HTMLElement>('[data-term-id="encounter"]')
    expect(encounterCard?.getAttribute('data-highlighted')).toBe('true')
    // M1 ontology deep link inside Encounter card
    const ontologyLink = within(encounterCard!).getByRole('link', { name: /M1 · 门诊就诊/ })
    expect(ontologyLink.getAttribute('href')).toBe('/ontology/?object=AGG-ENCOUNTER')

    // Back-stack button returns to Encounter Completion
    const backBtn = within(toolbar).getByRole('button', { name: '返回上一术语' })
    await user.click(backBtn)
    expect(window.location.search).toBe('?term=encounter-completion')

    // Toggle "已映射业务本体" filter switch narrows list to ontology-bound terms only
    expect(viewProjection.stats.ontologyBoundCount).toBeGreaterThan(0)
    expect(viewProjection.stats.ontologyBoundCount).toBeLessThan(viewProjection.terms.length)
    const ontologySwitch = within(filters).getByRole('switch', { name: '已映射业务本体' })
    await user.click(ontologySwitch)
    expect(
      within(toolbar).getByText(`${viewProjection.stats.ontologyBoundCount} / ${viewProjection.terms.length} 词条`),
    ).toBeTruthy()

    // Reset restores full list & clears ?term=
    const resetBtn = document.querySelector<HTMLButtonElement>('button[aria-label="重置全部筛选"]')!
    await user.click(resetBtn)
    expect(within(toolbar).getByText(`${viewProjection.terms.length} / ${viewProjection.terms.length} 词条`)).toBeTruthy()
    expect(window.location.search).toBe('')
  }, 60_000)

  it('honors ?term= URL deep link on mount', () => {
    window.history.replaceState(null, '', '/docs/glossary?term=case-truth')

    render(
      <MemoryRouter>
        <GlossaryDirectory data={viewProjection} meta={TEST_META} />
      </MemoryRouter>,
    )

    const caseTruthCard = document.querySelector<HTMLElement>('[data-term-id="case-truth"]')
    expect(caseTruthCard?.getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByRole('status').textContent).toContain('Case Truth')
  }, 30_000)
})
