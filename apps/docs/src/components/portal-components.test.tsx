import { createContext, useContext, useState, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/bindings'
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
import { ComponentPreviewGallery } from './component-preview.tsx'
import { ObjectExplorer } from './object-explorer.tsx'
import { OntologyModelsExplorer } from './ontology-models-explorer.tsx'
import type { PortalBuildMeta } from './source-link.tsx'
import { WorkflowViewer } from './workflow-viewer.tsx'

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
  it('renders all 14 outpatient business objects, filters by keyword, and switches to Encounter with full details', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/']}>
        <ObjectExplorer meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(outpatientProjection.businessObjects).toHaveLength(14)
    expect(screen.getByText(/命中 14 \/ 14/)).toBeTruthy()

    // Search filter narrows the directory cleanly
    const searchInput = screen.getByLabelText('搜索业务对象')
    await user.type(searchInput, 'AGG-ENCOUNTER')
    expect(screen.getByText(/命中 1 \/ 14/)).toBeTruthy()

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

    // Toggle full 14-object graph view
    await user.click(screen.getByRole('button', { name: '全部 14 对象全景图' }))
    expect(screen.getByTestId('mock-react-flow').getAttribute('data-node-count')).toBe('14')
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
  it('renders all 8 fixtures and exercises happy-path, CLINICAL_DOCUMENT_UNSIGNED gate block, authorization rejection, and reset', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ontology/actions']}>
        <ActionPlayground meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    expect(outpatientProjection.actionPlayground.fixtures).toHaveLength(8)
    expect(screen.getByText('合同验证样例 · 静态确定性演示（不连接后端、不执行真实写入）')).toBeTruthy()
    expect(screen.getByRole('button', { name: '全部（8）' })).toBeTruthy()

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
    expect(screen.getByText('ROLE_NOT_ALLOWED')).toBeTruthy()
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

describe('WorkflowViewer', () => {
  it('renders cross-role swimlanes, steps forward/backward, switches exception branches, and resets cleanly', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/workflows/']}>
        <WorkflowViewer meta={TEST_META} projection={outpatientProjection} />
      </MemoryRouter>,
    )

    // Business boundary notice & cross-role swimlanes
    expect(screen.getByText(/不含预约/)).toBeTruthy()
    expect(screen.getAllByText(/Encounter completed/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Scenario Run completed/).length).toBeGreaterThan(0)
    expect(screen.getByText('门诊挂号员岗位')).toBeTruthy()
    expect(screen.getByText('门诊分诊护士岗位')).toBeTruthy()
    expect(screen.getByText('门诊医生岗位')).toBeTruthy()
    expect(screen.getByText('门诊收费员岗位')).toBeTruthy()
    expect(screen.getByText('门诊药师岗位')).toBeTruthy()

    // Initial step is ACT-START
    expect(screen.getByText('主链路第 1 / 23 步')).toBeTruthy()

    const prevBtn = screen.getByRole('button', { name: /上一步/ })
    const nextBtn = screen.getByRole('button', { name: /下一步/ })
    const resetBtn = screen.getByRole('button', { name: /重置/ })

    expect((prevBtn as HTMLButtonElement).disabled).toBe(true)

    // Step forward twice
    await user.click(nextBtn)
    expect(screen.getByText('主链路第 2 / 23 步')).toBeTruthy()
    expect(screen.getAllByText('registration.synthetic-case.start').length).toBeGreaterThan(0)

    await user.click(nextBtn)
    expect(screen.getByText('主链路第 3 / 23 步')).toBeTruthy()

    // Step backward
    await user.click(prevBtn)
    expect(screen.getByText('主链路第 2 / 23 步')).toBeTruthy()

    // Switch to gate-blocked branch
    const unsignedBranchBtn = screen.getByRole('button', {
      name: /门禁阻断：未签首版病历（409 CLINICAL_DOCUMENT_UNSIGNED）/,
    })
    await user.click(unsignedBranchBtn)
    expect(screen.getByText(/当前分支演练：门禁阻断：未签首版病历/)).toBeTruthy()

    // Reset restores initial step & clears active branch
    await user.click(resetBtn)
    expect(screen.getByText('主链路第 1 / 23 步')).toBeTruthy()
    expect(screen.queryByText(/当前分支演练：/)).toBeNull()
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

describe('ComponentPreviewGallery', () => {
  it('exercises PatientBanner, OutpatientOrderGateGuidance, EncounterCompletionChecklist, theme toggle, and reset', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ui/']}>
        <ComponentPreviewGallery meta={TEST_META} />
      </MemoryRouter>,
    )

    // Initial PatientBanner synthetic patient & blocked gate state
    expect(screen.getByText('林建国（合成样例）')).toBeTruthy()
    expect(screen.getByText(/OutpatientOrderGateGuidance（开单前置门禁）/)).toBeTruthy()
    expect(screen.getByText(/EncounterCompletionChecklist（七项完诊门禁检查单）/)).toBeTruthy()

    // Switch OutpatientOrderGateGuidance to ready (gate passed)
    await user.click(screen.getByRole('button', { name: '门禁已满足（放行）' }))
    expect(screen.getByText(/门禁已通过：首版病历已签署且存在有效主诊断/)).toBeTruthy()

    // Switch EncounterCompletionChecklist to all-7-ready
    expect(screen.getByText(/高敏肌钙蛋白 I 报告已签发/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '全部七项通过（可完诊）' }))
    expect(screen.queryByText(/高敏肌钙蛋白 I 报告已签发/)).toBeNull()
    expect(screen.getByText(/7\s*\/\s*7/)).toBeTruthy()

    // Switch EncounterCompletionChecklist to empty-draft
    await user.click(screen.getByRole('button', { name: '初诊草稿态（多项未完）' }))
    expect(screen.getByText(/尚无已签署门诊病历/)).toBeTruthy()

    // Toggle dark preview theme
    const themeBtn = screen.getByRole('button', { name: /舞台主题：亮色/ })
    await user.click(themeBtn)
    expect(screen.getByRole('button', { name: /舞台主题：暗色/ })).toBeTruthy()

    // Reset restores light theme and initial blocked states
    await user.click(screen.getByRole('button', { name: /重置状态/ }))
    expect(screen.getByRole('button', { name: /舞台主题：亮色/ })).toBeTruthy()
    expect(screen.getByText(/已重置为初始合成状态/)).toBeTruthy()
  })
})
