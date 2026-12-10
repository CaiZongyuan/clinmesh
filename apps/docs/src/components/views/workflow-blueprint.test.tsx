import { resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/node'
import { projectClinMeshOntology } from '@clinmesh/ontology/projection'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import { extractWorkflowBlueprintProjection } from '../../../scripts/extractors/extract-workflow.ts'
import type { PortalBuildMeta } from '../source-link.tsx'

vi.mock('@rspress/core/runtime', () => ({
  useInRouterContext: () => false,
  useDark: () => false,
  BrowserOnly: ({
    children,
  }: {
    children?: () => ReactNode
    fallback?: ReactNode
  }) => <>{typeof children === 'function' ? children() : null}</>,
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
}))

import { WorkflowBlueprintView } from './workflow-blueprint.tsx'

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

const blueprintData = extractWorkflowBlueprintProjection(outpatientProjection)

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
  window.history.replaceState(null, '', '/workflows/')
})

describe('extractWorkflowBlueprintProjection', () => {
  it('deterministically derives 8 outpatient stages with explicit Encounter vs Scenario Run boundaries and zero forbidden leaks', () => {
    const secondRun = extractWorkflowBlueprintProjection(outpatientProjection)
    const serialized = JSON.stringify(blueprintData)

    expect(serialized).toBe(JSON.stringify(secondRun))
    expect(blueprintData.stages).toHaveLength(8)
    expect(blueprintData.counts.stages).toBe(8)

    // Walk-in boundary explicitly excludes Appointment & Slot
    expect(blueprintData.boundaries.walkInOnly).toBe(true)
    expect(blueprintData.boundaries.excludedResources).toEqual(['Appointment', 'Slot'])

    // Stage 7 = Clinical terminal (Encounter completed, Scenario Run still active)
    const stage7 = blueprintData.stages[6]
    expect(stage7?.id).toBe('completion-gate')
    expect(stage7?.index).toBe(7)
    expect(stage7?.milestone).toBe('encounter-completed')
    expect(stage7?.encounterPhase).toBe('completed')
    expect(stage7?.scenarioRunStatus).toBe('active')
    expect(stage7?.rules.some(rule => rule.id === 'RULE-COMPLETION-SEVEN-GATES')).toBe(true)

    // Stage 8 = Simulation terminal (Scenario Run completed after pharmacy dispense & refund zeroing)
    const stage8 = blueprintData.stages[7]
    expect(stage8?.id).toBe('post-complete-convergence')
    expect(stage8?.index).toBe(8)
    expect(stage8?.milestone).toBe('scenario-completed')
    expect(stage8?.encounterPhase).toBe('completed')
    expect(stage8?.scenarioRunStatus).toBe('completed')
    expect(stage8?.automations.some(auto => auto.id === 'AUTO-ENCOUNTER-POST-DISPENSE-CONVERGENCE')).toBe(true)

    // Full ontology coverage across the 8 blueprint stages
    expect(blueprintData.counts.fixtures).toBe(10)
    expect(blueprintData.counts.automations).toBe(3)
    expect(blueprintData.counts.rules).toBe(13)
    expect(blueprintData.stages[5]?.rules.find(rule => rule.id === 'RULE-REPORT-ACK-AUTHORIZATION')).toMatchObject({
      id: 'RULE-REPORT-ACK-AUTHORIZATION',
      errorCodes: ['ROLE_NOT_ALLOWED', 'WORKFLOW_CONFLICT'],
    })
    expect(blueprintData.mermaidChart.startsWith('flowchart TD')).toBe(true)
    expect(blueprintData.mermaidChart).toContain('ACT_DOC_COMPLETE_ENCOUNTER')
    expect(blueprintData.mermaidChart).toContain('ACT_END_SCENARIO_CONVERGED')

    // Zero forbidden secrets, local paths, or private simulation truth leaks
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `matched forbidden pattern: ${rule.label}`).toBe(false)
    }
  })
})

describe('WorkflowBlueprintView', () => {
  it('renders 8-stage × 5-layer service blueprint inside PortalShell, steps next/prev/reset, switches columns, and opens gate/operation/fixture details', async () => {
    const user = userEvent.setup()
    render(<WorkflowBlueprintView data={blueprintData} meta={TEST_META} />)

    // Wrapped in PortalShell with workflows-blueprint viewId
    const shell = screen.getByLabelText('ClinMesh 交互投影视图：workflows-blueprint')
    expect(shell.getAttribute('data-portal-view')).toBe('workflows-blueprint')

    // Dual-boundary & walk-in scope callout
    const boundaryRegion = screen.getByRole('region', { name: '现场普通门诊范围与双终态边界' })
    expect(within(boundaryRegion).getByText('无预约 / 无 Slot')).toBeTruthy()
    expect(within(boundaryRegion).getByText('Appointment')).toBeTruthy()
    expect(within(boundaryRegion).getByText('Slot')).toBeTruthy()
    expect(within(boundaryRegion).getByText(/第 7 阶段 · Encounter completed/)).toBeTruthy()
    expect(within(boundaryRegion).getByText(/第 8 阶段 · Scenario Run completed/)).toBeTruthy()

    // 5 architectural swimlanes present in matrix table
    const matrix = screen.getByRole('table', { name: '现场普通门诊 8 阶段 × 5 层服务蓝图矩阵' })
    expect(within(matrix).getByText('岗位操作')).toBeTruthy()
    expect(within(matrix).getByText('工作台界面（MU）')).toBeTruthy()
    expect(within(matrix).getByText('背后 Operation')).toBeTruthy()
    expect(within(matrix).getByText('核心对象状态')).toBeTruthy()
    expect(within(matrix).getByText('拦截门禁与错误码')).toBeTruthy()

    // Initial stage is stage 1 (prepare)
    expect(screen.getByText('阶段 1 / 8')).toBeTruthy()
    const prevBtn = screen.getByRole('button', { name: /上一阶段/ })
    const nextBtn = screen.getByRole('button', { name: /下一阶段/ })
    const resetBtn = screen.getByRole('button', { name: /重置/ })
    expect((prevBtn as HTMLButtonElement).disabled).toBe(true)

    // Step forward via 下一阶段 -> Stage 2 (挂号)
    await user.click(nextBtn)
    expect(screen.getByText('阶段 2 / 8')).toBeTruthy()
    expect(new URLSearchParams(window.location.search).get('stage')).toBe('registration')
    expect((prevBtn as HTMLButtonElement).disabled).toBe(false)
    const regInspector = screen.getByRole('region', { name: '垂直切面详情：阶段 02 挂号' })
    expect(within(regInspector).getByText('registration.synthetic-case.start')).toBeTruthy()

    // Switch column directly to Stage 6 (医技 / 处方) and inspect Operations, Gates, Events, and Fixtures
    await user.click(within(matrix).getByRole('button', { name: /选择阶段 06：医技 \/ 处方/ }))
    expect(screen.getByText('阶段 6 / 8')).toBeTruthy()
    const stage6Inspector = screen.getByRole('region', { name: '垂直切面详情：阶段 06 医技 / 处方' })

    // Verify Operation deep links (/agent/operations?op=..., /ontology/?object=..., /docs/entities?entity=...)
    const opLink = within(stage6Inspector).getByRole('link', { name: 'encounter.laboratory-request.issue' })
    expect(opLink.getAttribute('href')).toBe('/agent/operations?op=encounter.laboratory-request.issue')

    const objLinks = within(stage6Inspector).getAllByRole('link', { name: /InvestigationRequest/ })
    expect(objLinks.some(el => el.getAttribute('href') === '/ontology/?object=AGG-INVESTIGATION-REQUEST')).toBe(true)

    const entityLinks = within(stage6Inspector).getAllByRole('link', { name: /实体枢纽/ })
    expect(entityLinks.some(el => el.getAttribute('href')?.startsWith('/docs/entities?entity='))).toBe(true)

    // Switch to 拦截门禁与错误码 tab
    const tablist = within(stage6Inspector).getByRole('tablist', { name: '服务蓝图垂直切面解剖标签' })
    await user.click(within(tablist).getByRole('tab', { name: /拦截门禁与错误码/ }))
    expect(within(stage6Inspector).getByText('RULE-DOC-SIGNED-ORDER-GATE')).toBeTruthy()
    expect(within(stage6Inspector).getByText('CLINICAL_DOCUMENT_UNSIGNED')).toBeTruthy()
    expect(within(stage6Inspector).getByText('RULE-PAY-UNKNOWN-RECOVER-ONLY')).toBeTruthy()

    // Switch to 领域事件与联动 tab (must use 业务联动 Automation, never 仿真 Scenario)
    await user.click(within(tablist).getByRole('tab', { name: /领域事件与联动/ }))
    expect(within(stage6Inspector).getByText('AUTO-PREPAID-LAB-LIS-RELEASE')).toBeTruthy()
    expect(within(stage6Inspector).getByText('业务联动 (Automation)')).toBeTruthy()

    // Switch to 真实 Fixture 演练 tab and verify /ontology/actions?fixture=... link
    await user.click(within(tablist).getByRole('tab', { name: /真实 Fixture 演练/ }))
    expect(within(stage6Inspector).getByText('FIX-LAB-ISSUE-GATE-UNSIGNED')).toBeTruthy()
    const playgroundLinks = within(stage6Inspector).getAllByRole('link', { name: /在 ActionPlayground 中演练/ })
    expect(
      playgroundLinks.some(el => el.getAttribute('href') === '/ontology/actions?fixture=FIX-LAB-ISSUE-GATE-UNSIGNED'),
    ).toBe(true)

    // Switch to Stage 7 (Encounter completed) vs Stage 8 (Scenario Run completed)
    await user.click(within(matrix).getByRole('button', { name: /选择阶段 07：完诊门禁/ }))
    expect(screen.getByText('Scenario Run: active')).toBeTruthy()
    await user.click(within(matrix).getByRole('button', { name: /选择阶段 08：收费发药收敛/ }))
    expect(screen.getByText('Scenario Run: completed')).toBeTruthy()

    // Toggle focus column switch & reset restores Stage 1 and clears ?stage=
    await user.click(screen.getByRole('switch', { name: '聚焦选中垂直切面' }))
    await user.click(resetBtn)
    expect(screen.getByText('阶段 1 / 8')).toBeTruthy()
    expect(new URLSearchParams(window.location.search).get('stage')).toBeNull()
    expect(screen.getByText('Scenario Run: active')).toBeTruthy()

    // Collapsible Mermaid static overview renders fallback source text
    expect(screen.getByText(/展开静态流程图总览/)).toBeTruthy()
    expect(screen.getByText(/flowchart TD/)).toBeTruthy()
  })

  it('hydrates selected stage from ?stage= URL deep link', () => {
    window.history.replaceState(null, '', '/workflows/?stage=completion-gate')
    render(<WorkflowBlueprintView data={blueprintData} meta={TEST_META} />)

    expect(screen.getByText('阶段 7 / 8')).toBeTruthy()
    expect(
      screen.getByRole('region', { name: '垂直切面详情：阶段 07 完诊门禁' }),
    ).toBeTruthy()
  })
})
