import { resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import { extractOperationsProjection } from '../../../scripts/extractors/extract-operations.ts'
import type { PortalBuildMeta } from '../source-link.tsx'

vi.mock('@rspress/core/runtime', () => ({
  useInRouterContext: () => false,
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

import { OperationsReference } from './operations-reference.tsx'
import { OperationDetailPanel } from './operations/operation-detail-panel.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const projection = extractOperationsProjection(REPO_ROOT)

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
  window.history.replaceState(null, '', '/agent/operations')
})

describe('extractOperationsProjection', () => {
  it('extracts at least 200 real operations deterministically without forbidden leaks', () => {
    const secondRun = extractOperationsProjection(REPO_ROOT)

    expect(projection.operations.length).toBeGreaterThanOrEqual(200)
    expect(projection.totalOperations).toBe(projection.operations.length)
    expect(projection.counts.total).toBe(projection.operations.length)
    expect(JSON.stringify(projection)).toBe(JSON.stringify(secondRun))

    const domainTotal = projection.domains.reduce((sum, domain) => sum + domain.total, 0)
    expect(domainTotal).toBe(projection.totalOperations)
    expect(projection.excludedRoutes.length).toBeGreaterThan(0)

    for (const op of projection.operations) {
      expect(op.cliPath.length).toBeGreaterThan(0)
      expect(op.cliCommand).toBe(`clinmesh ${op.cliPath.join(' ')}`)
      expect(typeof op.previewable).toBe('boolean')
    }

    const paymentConfirm = projection.operations.find(op => op.id === 'payment.multi-charge.confirm')
    expect(paymentConfirm).toBeDefined()
    expect(paymentConfirm?.risk).toBe('high-risk-write')
    expect(paymentConfirm?.idempotency).toBe('required')
    expect(paymentConfirm?.expectedVersions).toBe(true)
    expect(paymentConfirm?.previewable).toBe(false)
    expect(paymentConfirm?.previewToken).toBe('required')
    expect(paymentConfirm?.agentTier).toBe('confirm')
    expect(paymentConfirm?.ontologyAction).not.toBeNull()
    expect(paymentConfirm?.route).not.toBeNull()
    expect(paymentConfirm?.catalogLine).not.toBeNull()
    expect(paymentConfirm?.skillLine).not.toBeNull()

    const diagnosisConfirm = projection.operations.find(op => op.id === 'encounter.diagnosis.confirm')
    expect(diagnosisConfirm?.previewable).toBe(true)

    const serialized = JSON.stringify(projection)
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `matched forbidden pattern: ${rule.label}`).toBe(false)
    }
  })
})

describe('OperationsReference', () => {
  it('renders default operation inside PortalShell, supports search/risk filtering, switching ops, and console tabs', async () => {
    const user = userEvent.setup()
    render(<OperationsReference data={projection} meta={TEST_META} />)

    const shell = screen.getByLabelText('ClinMesh 交互投影视图：operations-reference')
    expect(shell.getAttribute('data-portal-view')).toBe('operations-reference')

    const initialDetail = screen.getByRole('region', {
      name: 'Operation 参考详情：payment.multi-charge.confirm',
    })
    expect(within(initialDetail).getByText('必须携带 Idempotency-Key')).toBeTruthy()
    expect(within(initialDetail).getByText('强校验预期资源版本')).toBeTruthy()
    expect(within(initialDetail).getByText('必须先 Preview 冻结 Token')).toBeTruthy()
    expect(within(initialDetail).getByText('必须人工 1-click 确认')).toBeTruthy()
    expect(within(initialDetail).getByText('收费员')).toBeTruthy()

    // Direct links to Entity Hub, Ontology Object, Action Playground, and commit-pinned SourceLink
    const entityLinks = within(initialDetail).getAllByRole('link', { name: /实体枢纽反链|op:payment\.multi-charge\.confirm/ })
    expect(entityLinks.some(el => el.getAttribute('href') === '/docs/entities?entity=op%3Apayment.multi-charge.confirm')).toBe(true)

    const ontologyLink = within(initialDetail).getByRole('link', { name: /查看本体对象/ })
    expect(ontologyLink.getAttribute('href')?.startsWith('/ontology/?object=')).toBe(true)

    const playgroundLink = within(initialDetail).getByRole('link', { name: /动作演练场/ })
    expect(playgroundLink.getAttribute('href')).toBe('/ontology/actions?operation=payment.multi-charge.confirm')

    const catalogSourceLink = within(initialDetail).getByRole('link', { name: /his-operations\.ts/ })
    expect(catalogSourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)

    // Console tab switching (CLI -> Payload -> HTTP -> Agent Tool)
    const consoleTablist = within(initialDetail).getByRole('tablist', { name: '调用示例控制台视图' })
    expect(within(initialDetail).getByText(/clinmesh operations schema payment\.multi-charge\.confirm/)).toBeTruthy()

    await user.click(within(consoleTablist).getByRole('tab', { name: '合成载荷 JSON' }))
    expect(within(initialDetail).getByRole('tabpanel', { name: '合成载荷 JSON' })).toBeTruthy()
    expect(within(initialDetail).getByText('合成数据')).toBeTruthy()

    await user.click(within(consoleTablist).getByRole('tab', { name: 'HTTP 请求' }))
    expect(within(initialDetail).getByText(/POST \/api\/his\/.*HTTP\/1\.1/)).toBeTruthy()

    await user.click(within(consoleTablist).getByRole('tab', { name: 'Agent Tool' }))
    expect(within(initialDetail).getByText(/"requiresHumanConfirmation": true/)).toBeTruthy()

    // Search filters the faceted tree, auto-expands, and switches active Operation + ?op= query param
    const searchInput = screen.getByLabelText('过滤操作树')
    await user.type(searchInput, 'encounter.complete')
    const tree = screen.getByRole('tree', { name: 'Operation 分面目录树' })
    const completeLeaf = within(tree).getByRole('treeitem', { name: /POST\s+encounter\.complete/ })
    await user.click(completeLeaf)

    expect(
      screen.getByRole('region', { name: 'Operation 参考详情：encounter.complete' }),
    ).toBeTruthy()
    expect(new URLSearchParams(window.location.search).get('op')).toBe('encounter.complete')

    // Clear search and test risk filter
    await user.click(screen.getByLabelText('清空树过滤'))
    await user.click(screen.getByRole('button', { name: '仅显示只读操作' }))
    expect(screen.getByText(`${projection.counts.read} / ${projection.totalOperations}`)).toBeTruthy()
  })

  it('hydrates active Operation from ?op= URL query parameter', () => {
    window.history.replaceState(null, '', '/agent/operations?op=encounter.complete')
    render(<OperationsReference data={projection} meta={TEST_META} />)

    expect(
      screen.getByRole('region', { name: 'Operation 参考详情：encounter.complete' }),
    ).toBeTruthy()
  })

  it('prioritizes deny tier guidance over read-only query codemode text for denied operations', () => {
    const sampleReadOp = projection.operations.find(op => op.mode === 'query' && op.risk === 'read')
    expect(sampleReadOp).toBeDefined()
    const deniedReadOp = { ...sampleReadOp!, agentTier: 'deny' as const }
    const roleByCode = new Map(projection.roles.map(role => [role.code, role]))

    render(
      <OperationDetailPanel
        op={deniedReadOp}
        sources={projection.sources}
        roleByCode={roleByCode}
        siblings={[deniedReadOp]}
        meta={TEST_META}
        onSelectOp={() => undefined}
      />,
    )

    const detail = screen.getByRole('region', { name: `Operation 参考详情：${deniedReadOp.id}` })
    expect(within(detail).getByText('硬黑名单禁止调用')).toBeTruthy()
    expect(within(detail).getByText(/硬黑名单边界：内置助手永久禁止调用/)).toBeTruthy()
    expect(within(detail).queryByText(/允许只读编排/)).toBeNull()
  })
})
