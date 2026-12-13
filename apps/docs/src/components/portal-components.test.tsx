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
      setSearchParamsState(prev => (typeof next === 'function' ? next(prev) : new URLSearchParams(next)))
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
  BrowserOnly: ({
    children,
  }: {
    children?: () => ReactNode
    fallback?: ReactNode
  }) => <>{typeof children === 'function' ? children() : null}</>,
  useDark: () => false,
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
    <div data-edge-count={edges?.length ?? 0} data-node-count={nodes?.length ?? 0} data-testid="mock-react-flow">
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
import { ActionPlayground } from './action-playground.tsx'
import { ObjectExplorer } from './object-explorer.tsx'
import { OntologyModelsExplorer } from './ontology-models-explorer.tsx'
import type { PortalBuildMeta } from './source-link.tsx'

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'issue-618-interactive-docs-ontology',
}

const ontologyDir = resolve(import.meta.dirname, '../../../../docs/ontology/outpatient')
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
})

describe('ObjectExplorer', () => {
  it('renders all 19 outpatient business objects, filters by keyword, and switches to Encounter with full details', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/']}>
        <ObjectExplorer meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(outpatientProjection.businessObjects).toHaveLength(19)
    expect(outpatientProjection.businessObjects.map(obj => obj.id)).toContain('AGG-DIAGNOSTIC-CLOSURE')
    expect(outpatientProjection.businessObjects.map(obj => obj.id)).toContain('AGG-EXTERNAL-DOCUMENT')
    expect(outpatientProjection.businessObjects.map(obj => obj.id)).toContain('AGG-CARE-WORK-ITEM')
    expect(screen.getByText(/命中 19 \/ 19/)).toBeTruthy()

    // Search filter narrows the directory cleanly
    const searchInput = screen.getByLabelText('搜索业务对象')
    await user.type(searchInput, 'AGG-ENCOUNTER')
    expect(screen.getByText(/命中 1 \/ 19/)).toBeTruthy()

    // Switch to Encounter from the accessible directory
    const encounterBtn = screen.getByRole('button', { name: /Encounter.*AGG-ENCOUNTER/ })
    await user.click(encounterBtn)

    const detailRegion = screen.getByRole('region', { name: '业务对象详情：Encounter' })
    expect(within(detailRegion).getByText('FHIR R5 Encounter · FHIR R5 原生归属')).toBeTruthy()
    expect(within(detailRegion).getByText(/核心属性、值对象与数据字典（8 项属性）/)).toBeTruthy()
    // Attributes, associations, merged Operation Catalog actions, M3 rules, and commit-pinned SourceLink
    expect(within(detailRegion).getByText('encounter.complete')).toBeTruthy()
    expect(within(detailRegion).getByText('clinmesh encounter complete')).toBeTruthy()
    expect(within(detailRegion).getByText('RULE-COMPLETION-SEVEN-GATES')).toBeTruthy()
    expect(within(detailRegion).getByText(/跨对象关联（12 条/)).toBeTruthy()

    const sourceLink = within(detailRegion).getByRole('link', { name: /单一门诊 Encounter 与七项完诊门禁/ })
    expect(sourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)

    // Toggle full 18-object graph view
    await user.click(screen.getByRole('button', { name: '全部 19 对象全景图' }))
    expect(screen.getByTestId('mock-react-flow').getAttribute('data-node-count')).toBe('19')
  })

  it('honors ?object=Encounter URL deep link inside MemoryRouter', () => {
    render(
      <MemoryRouter initialEntries={['/ontology/?object=Encounter']}>
        <ObjectExplorer meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(screen.getByRole('region', { name: '业务对象详情：Encounter' })).toBeTruthy()
  })

  it('works cleanly even without a Router wrapper', async () => {
    const user = userEvent.setup()
    render(<ObjectExplorer meta={TEST_META} projection={outpatientProjection} />)
    await user.click(screen.getByRole('button', { name: /Encounter.*AGG-ENCOUNTER/ }))
    expect(screen.getByRole('region', { name: '业务对象详情：Encounter' })).toBeTruthy()
  })
})

describe('ActionPlayground', () => {
  it('renders all 15 fixtures and exercises happy-path, CLINICAL_DOCUMENT_UNSIGNED gate block, authorization rejection, and reset', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/actions']}>
        <ActionPlayground meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(outpatientProjection.actionPlayground.fixtures).toHaveLength(15)
    expect(screen.getByText('合同验证样例 · 静态确定性演示（不连接后端、不执行真实写入）')).toBeTruthy()
    expect(screen.getByRole('button', { name: '全部（15）' })).toBeTruthy()

    // 1. Happy-path execution & reset
    await user.click(screen.getByRole('button', { name: /现场挂号成功/ }))
    await user.click(screen.getByRole('button', { name: '运行推演' }))

    expect(screen.getByText(/推演结果：允许并完成提交/)).toBeTruthy()
    expect(screen.getByText('Before / After 状态变化对照表')).toBeTruthy()
    expect(screen.getAllByText('Registration/reg-demo-001').length).toBeGreaterThan(0)
    expect(screen.getByText('Registration.Created')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '重置' }))
    expect(screen.queryByText('Before / After 状态变化对照表')).toBeNull()

    // 2. CLINICAL_DOCUMENT_UNSIGNED gate rejection
    await user.click(screen.getByRole('button', { name: /未签首版病历开具处方门禁拒绝/ }))
    await user.click(screen.getByRole('button', { name: '运行推演' }))

    expect(screen.getByText(/推演结果：服务端校验拒绝/)).toBeTruthy()
    expect(screen.getAllByText('CLINICAL_DOCUMENT_UNSIGNED').length).toBeGreaterThan(0)
    expect(screen.getByText('Before / After 状态变化对照表')).toBeTruthy()
    expect(screen.getByText(/无持久化写入/)).toBeTruthy()

    // 3. Authorization rejection (role not allowed)
    await user.click(screen.getByRole('button', { name: /岗位越权拒绝/ }))
    expect(screen.queryByText('Before / After 状态变化对照表')).toBeNull()
    await user.click(screen.getByRole('button', { name: '运行推演' }))

    expect(screen.getAllByText('FORBIDDEN').length).toBeGreaterThan(0)
    expect(screen.getAllByText('ROLE_NOT_ALLOWED').length).toBeGreaterThan(0)
    expect(screen.getByText('Before / After 状态变化对照表')).toBeTruthy()
  })

  it('honors ?fixture= deep link and works without a Router wrapper', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/actions?fixture=FIX-PAY-CONFIRM-AMBIGUOUS']}>
        <ActionPlayground meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(screen.getByRole('region', { name: /门诊收款返回未知结果/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '运行推演' }))
    expect(screen.getByText(/ambiguous（通道结果未知，锁定等待查回执）/)).toBeTruthy()
  })
})

describe('OntologyModelsExplorer', () => {
  it('switches across M3, ME, M4 (Automation / 业务联动), and M5 (Practitioner Role / 岗位与授权) tabs', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/models']}>
        <OntologyModelsExplorer meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    // Default tab is M3 Business Rules
    expect(screen.getByText('RULE-COMPLETION-SEVEN-GATES')).toBeTruthy()

    // Switch to ME Business Events
    await user.click(screen.getByRole('tab', { name: /ME 业务事件/ }))
    expect(screen.getByText('Registration.Created')).toBeTruthy()

    // Switch to M4 Business Automations — must display 业务联动 (Automation), never 仿真 Scenario
    await user.click(screen.getByRole('tab', { name: /M4 业务联动/ }))
    expect(screen.getByText('M4 业务联动（Automation）')).toBeTruthy()
    expect(screen.getAllByText('业务联动 (Automation)').length).toBeGreaterThan(0)
    expect(screen.queryByText(/仿真 Scenario/)).toBeNull()

    // Switch to M5 Practitioner Role & Authorization Policy
    await user.click(screen.getByRole('tab', { name: /M5 岗位与授权/ }))
    expect(screen.getByText('M5 岗位与授权（Practitioner Role & Authorization Policy）')).toBeTruthy()
    expect(screen.getByText('outpatient-doctor')).toBeTruthy()
    expect(screen.getByText('门诊医生岗位')).toBeTruthy()
  })
})
