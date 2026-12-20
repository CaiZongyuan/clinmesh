import { createContext, useContext, useState, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/node'
import { projectClinMeshOntology } from '@clinmesh/ontology/projection'

interface MockRouterState {
  readonly searchParams: URLSearchParams
  readonly setSearchParams: (
    next: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams),
  ) => void
}

const MockRouterContext = createContext<MockRouterState | null>(null)

function extractInitialSearch(initialEntries?: readonly string[]): string {
  const first = initialEntries?.[0] ?? '/'
  const idx = first.indexOf('?')
  return idx >= 0 ? first.slice(idx + 1) : ''
}

vi.mock('@rspress/core/runtime', () => ({
  MemoryRouter: ({
    initialEntries,
    children,
  }: {
    initialEntries?: readonly string[]
    children?: ReactNode
  }) => {
    const [searchParams, setSearchParamsState] = useState<URLSearchParams>(
      () => new URLSearchParams(extractInitialSearch(initialEntries)),
    )
    const setSearchParams: MockRouterState['setSearchParams'] = next => {
      setSearchParamsState(prev =>
        typeof next === 'function' ? next(prev) : new URLSearchParams(next),
      )
    }
    return (
      <MockRouterContext.Provider value={{ searchParams, setSearchParams }}>
        {children}
      </MockRouterContext.Provider>
    )
  },
  useInRouterContext: () => useContext(MockRouterContext) !== null,
  useSearchParams: () => {
    const ctx = useContext(MockRouterContext)
    if (ctx === null) {
      throw new Error('useSearchParams must be used within MemoryRouter')
    }
    return [ctx.searchParams, ctx.setSearchParams] as const
  },
  Link: ({
    to,
    className,
    title,
    children,
  }: {
    to: string
    className?: string
    title?: string
    children?: ReactNode
  }) => (
    <a className={className} href={to} title={title}>
      {children}
    </a>
  ),
  BrowserOnly: ({
    children,
  }: {
    children?: () => ReactNode
    fallback?: ReactNode
  }) => <>{typeof children === 'function' ? children() : null}</>,
}))

vi.mock('@xyflow/react', () => ({
  MarkerType: { ArrowClosed: 'arrowclosed' },
  Background: () => null,
  Controls: () => null,
  ReactFlow: ({
    nodes,
    edges,
    onNodeClick,
  }: {
    nodes?: readonly { id: string; data?: { label?: ReactNode } }[]
    edges?: readonly { id: string }[]
    onNodeClick?: (event: unknown, node: { id: string }) => void
  }) => (
    <div
      data-edge-count={edges?.length ?? 0}
      data-node-count={nodes?.length ?? 0}
      data-testid="mock-react-flow"
    >
      {(nodes ?? []).map(node => (
        <button
          data-flow-node-id={node.id}
          key={node.id}
          onClick={event => { onNodeClick?.(event, node) }}
          type="button"
        >
          {node.data?.label}
        </button>
      ))}
    </div>
  ),
}))

import { MemoryRouter } from '@rspress/core/runtime'
import type { PortalBuildMeta } from '../source-link.tsx'
import { ObjectLifecycleView } from './object-lifecycle-view.tsx'
import { buildOntologyLookup, deriveStateMachine } from './object-lifecycle/model-helpers.ts'
import { layoutStateMachineSvg } from './object-lifecycle/state-machine-graph.tsx'

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const ontologyDir = resolve(import.meta.dirname, '../../../../../docs/ontology/outpatient')
const loadedOntology = loadClinMeshOntologyPackage(ontologyDir)
const outpatientProjection = projectClinMeshOntology(
  loadedOntology.suite,
  loadedOntology.bindings,
  hisOperationCatalog,
  loadedOntology.actionFixtures,
)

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
  if (typeof window !== 'undefined') {
    window.history.replaceState(null, '', '/')
  }
})

describe('ObjectLifecycleView state machine derivation', () => {
  it('derives deterministic state machines or CRUD coordination matrices for all 19 outpatient objects', () => {
    const lookup = buildOntologyLookup(outpatientProjection)
    expect(outpatientProjection.businessObjects).toHaveLength(19)
    const workItem = outpatientProjection.businessObjects.find(obj => obj.id === 'AGG-CARE-WORK-ITEM')!
    expect(deriveStateMachine(workItem, lookup).nodes.map(node => node.id)).toEqual([
      'scheduled', 'pending-contact', 'dispatched', 'awaiting-patient', 'auto-completed',
      'pending-escalation', 'in-progress', 'resolved', 'cancelled-opt-out', 'superseded-by-revision', 'cancelled',
    ])
    const plan = outpatientProjection.businessObjects.find(obj => obj.id === 'AGG-CARE-PLAN')!
    expect(deriveStateMachine(plan, lookup).nodes.map(node => node.id)).toEqual([
      'draft', 'active', 'on-hold', 'completed', 'revoked',
    ])
    const scribe = outpatientProjection.businessObjects.find(obj => obj.id === 'AGG-AMBIENT-SCRIBE')!
    const machine = deriveStateMachine(scribe, lookup)
    expect(machine.hasExplicitMachine).toBe(false)
    expect(machine.nodes.map(node => node.id)).toEqual(['pending', 'recording', 'paused', 'declined', 'ended'])

    let explicitCount = 0
    let matrixCount = 0
    for (const obj of outpatientProjection.businessObjects) {
      const first = deriveStateMachine(obj, lookup)
      const second = deriveStateMachine(obj, lookup)
      expect(JSON.stringify(first)).toBe(JSON.stringify(second))
      expect(first.nodes.length).toBe(obj.lifecycle.length)

      if (first.hasExplicitMachine) {
        explicitCount += 1
        expect(first.edges.length).toBeGreaterThan(0)
        const layout = layoutStateMachineSvg(first)
        expect(layout.positioned.length).toBe(first.nodes.length)
        expect(layout.width).toBeGreaterThanOrEqual(820)
      } else {
        matrixCount += 1
      }
    }

    expect(explicitCount).toBe(11)
    expect(matrixCount).toBe(8)
  })
})

describe('ObjectLifecycleView', () => {
  it('defaults to Encounter state machine inside PortalShell, inspects M5/M3/ME/Operation links, and toggles state & cross-object views', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/']}>
        <ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    // PortalShell provenance & all 19 objects exposed in switcher pills
    expect(screen.getByLabelText('ClinMesh 交互投影视图：ontology-objects')).toBeTruthy()
    const quickSwitch = screen.getByRole('group', { name: '全部 19 个业务对象快捷切换' })
    expect(within(quickSwitch).getAllByRole('button')).toHaveLength(19)

    // Default Encounter state machine header, orthogonal secondary axis & SVG stage
    expect(screen.getByRole('heading', { name: /门诊就诊（Encounter）状态机与转换契约/ })).toBeTruthy()
    expect(screen.getByText(/正交副轴 · 门诊病例阶段 \(workflowStage\)/)).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Encounter 状态机交互图' })).toBeTruthy()

    // Default edge inspector shows flagship Encounter.complete contract (M5, M3, ME, Operation links, SourceLink)
    const edgeInspector = screen.getByRole('region', { name: /转换边契约透视：门诊完诊/ })
    expect(within(edgeInspector).getByText('outpatient-doctor')).toBeTruthy()
    expect(within(edgeInspector).getByText('门诊医生岗位')).toBeTruthy()
    expect(within(edgeInspector).getByText('RULE-COMPLETION-SEVEN-GATES')).toBeTruthy()
    expect(within(edgeInspector).getByText('Encounter.Completed')).toBeTruthy()
    expect(within(edgeInspector).getByText('clinmesh encounter complete')).toBeTruthy()

    const opLink = within(edgeInspector).getByRole('link', { name: 'encounter.complete' })
    expect(opLink.getAttribute('href')).toBe('/agent/operations?op=encounter.complete')

    const playgroundLink = within(edgeInspector).getByRole('link', { name: /演练场样例/ })
    expect(playgroundLink.getAttribute('href')).toBe(
      '/ontology/actions?fixture=FIX-COMPLETE-NON-RESPONSIBLE-DOCTOR',
    )

    const entityHubOpLink = within(edgeInspector).getByRole('link', { name: /实体枢纽/ })
    expect(entityHubOpLink.getAttribute('href')).toBe('/docs/entities?entity=op%3Aencounter.complete')

    const ruleEntityLink = within(edgeInspector).getByRole('link', { name: 'RULE-COMPLETION-SEVEN-GATES' })
    expect(ruleEntityLink.getAttribute('href')).toBe('/docs/entities?entity=rule%3ARULE-COMPLETION-SEVEN-GATES')

    const sourceLinks = within(edgeInspector)
      .getAllByRole('link')
      .filter(el => el.getAttribute('href')?.includes(TEST_META.repositoryRef) === true)
    expect(sourceLinks.length).toBeGreaterThan(0)

    // Click state node 'in-progress' -> inspect outgoing actions, invariants & M2 read queries
    await user.click(screen.getByRole('button', { name: /选择状态节点：in-progress/ }))
    const stateInspector = screen.getByRole('region', { name: '状态节点视角：in-progress' })
    expect(within(stateInspector).getByText('singleResponsibleDoctor')).toBeTruthy()
    expect(within(stateInspector).getByRole('link', { name: 'doctor.queue.list' }).getAttribute('href')).toBe(
      '/agent/operations?op=doctor.queue.list',
    )

    // Click outgoing transition card -> returns to edge contract inspector
    await user.click(within(stateInspector).getByRole('button', { name: /查看触发动作契约：门诊完诊/ }))
    expect(screen.getByRole('region', { name: /转换边契约透视：门诊完诊/ })).toBeTruthy()

    // Click cross-object edge (arrived -> triaged driven by TriageRecord) and jump to owning object
    await user.click(screen.getByRole('button', { name: /选择转换边：.*arrived → triaged/ }))
    await user.click(screen.getByRole('button', { name: /切换到归属对象 TriageRecord/ }))
    expect(screen.getByRole('heading', { name: /门诊分诊评估（TriageRecord）状态机与转换契约/ })).toBeTruthy()
    expect(screen.getByLabelText('业务对象漫游足迹')).toBeTruthy()
  })

  it('switches to Patient and renders declared lifecycle strip + Create/Read/Update/Archive coordination matrix', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/']}>
        <ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: '切换到业务对象 Patient（患者主索引）' }))
    expect(screen.getByRole('heading', { name: /患者主索引（Patient）状态机与转换契约/ })).toBeTruthy()

    const matrixRegion = screen.getByRole('region', { name: 'Patient 生命周期与协同动作矩阵' })
    expect(within(matrixRegion).getByText('无本聚合显式状态写命令 · 矩阵视图')).toBeTruthy()
    expect(within(matrixRegion).getByText('创建（Create）')).toBeTruthy()
    expect(within(matrixRegion).getByText('读取（Read）')).toBeTruthy()
    expect(within(matrixRegion).getByText('更新（Update）')).toBeTruthy()
    expect(within(matrixRegion).getByText('归档 / 终结（Archive）')).toBeTruthy()
    expect(within(matrixRegion).getByText('syntheticOnlyPatient (ALWAYS)')).toBeTruthy()

    const entityLink = within(matrixRegion).getByRole('link', { name: /实体枢纽反链/ })
    expect(entityLink.getAttribute('href')).toBe('/docs/entities?entity=obj%3AAGG-PATIENT')

    // Jump from Patient's associated aggregate button directly to Encounter state machine
    await user.click(within(matrixRegion).getByRole('button', { name: /切换到关联对象 Encounter/ }))
    expect(screen.getByRole('heading', { name: /门诊就诊（Encounter）状态机与转换契约/ })).toBeTruthy()
  })

  it('switches between lifecycle state machine and full ObjectExplorer graph view via SegmentedControl', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/?object=Encounter']}>
        <ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    const lifecycleRadio = screen.getByRole('radio', { name: '生命周期状态机' })
    const graphRadio = screen.getByRole('radio', { name: '全域对象关系图' })
    expect(lifecycleRadio.getAttribute('aria-checked')).toBe('true')
    expect(graphRadio.getAttribute('aria-checked')).toBe('false')

    // Switch to Graph mode -> reuses ObjectExplorer showing Encounter & all 19 objects
    await user.click(graphRadio)
    expect(graphRadio.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(/命中 19 \/ 19/)).toBeTruthy()
    expect(screen.getByRole('region', { name: '业务对象详情：Encounter' })).toBeTruthy()
    expect(screen.getByTestId('mock-react-flow')).toBeTruthy()

    // Switch back to Lifecycle mode
    await user.click(lifecycleRadio)
    expect(lifecycleRadio.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('img', { name: 'Encounter 状态机交互图' })).toBeTruthy()
  })

  it('restores ?object= by name or ID and ?view=graph deep links, and works cleanly standalone', async () => {
    const user = userEvent.setup()

    // 1. Deep link by aggregate ID (?object=AGG-PRESCRIPTION)
    const { unmount } = render(
      <MemoryRouter initialEntries={['/ontology/?object=AGG-PRESCRIPTION']}>
        <ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: /门诊处方与用药结论（Prescription）状态机与转换契约/ })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Prescription 状态机交互图' })).toBeTruthy()
    unmount()

    // 2. Deep link directly into graph view (?object=Encounter&view=graph)
    const second = render(
      <MemoryRouter initialEntries={['/ontology/?object=Encounter&view=graph']}>
        <ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('radio', { name: '全域对象关系图' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('region', { name: '业务对象详情：Encounter' })).toBeTruthy()
    second.unmount()

    // 3. Standalone without Router wrapper (SSR-safe hydration from window.location.search)
    window.history.replaceState(null, '', '/ontology/?object=Encounter')
    render(<ObjectLifecycleView meta={TEST_META} projection={outpatientProjection} />)
    expect(screen.getByRole('heading', { name: /门诊就诊（Encounter）状态机与转换契约/ })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '下一个业务对象' }))
    expect(screen.getByRole('heading', { name: /十二字段结构化门诊病历（ClinicalDocument）状态机与转换契约/ })).toBeTruthy()
    expect(window.location.search).toContain('object=ClinicalDocument')
  })
})
