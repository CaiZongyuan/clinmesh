import { createContext, useContext, useState, type ReactNode } from 'react'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  FORBIDDEN_PUBLIC_PREFIXES,
} from '../../../public-manifest.ts'
import { extractCommandMechanismProjection } from '../../../scripts/extractors/extract-mechanisms.ts'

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
  useDark: () => false,
}))

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async (id: string, chart: string) => ({
      svg: `<svg data-testid="mock-mermaid-svg" id="${id}"><title>${chart.slice(0, 32)}</title></svg>`,
    })),
  },
}))

import { MemoryRouter } from '@rspress/core/runtime'
import type { PortalBuildMeta } from '../source-link.tsx'
import { CommandMechanismView } from './command-mechanism-view.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const projection = extractCommandMechanismProjection(REPO_ROOT)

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

describe('extractCommandMechanismProjection', () => {
  it('parses all 9 core STRICT SQLite tables including migration additions and truthful audit_head ddlNote', () => {
    expect(projection.stats.coreTableCount).toBe(9)
    expect(projection.tables).toHaveLength(9)

    const tableNames = projection.tables.map(table => table.name)
    expect(tableNames).toStrictEqual([
      'fhir_resource',
      'fhir_history',
      'fhir_sp_string',
      'command_receipt',
      'command_effect',
      'audit_head',
      'audit_log',
      'action_trace',
      'outbox_event',
    ])

    const receiptTable = projection.tables.find(table => table.name === 'command_receipt')
    expect(receiptTable).toBeDefined()
    expect(receiptTable?.columns.map(col => col.name)).toContain('practitioner_role_id')
    expect(receiptTable?.columns.map(col => col.name)).toContain('request_id')
    expect(receiptTable?.columns.map(col => col.name)).toContain('audit_id')
    expect(receiptTable?.columns.map(col => col.name)).toContain('trace_id')

    const outboxTable = projection.tables.find(table => table.name === 'outbox_event')
    expect(outboxTable).toBeDefined()
    expect(outboxTable?.columns.map(col => col.name)).toContain('lease_version')
    expect(outboxTable?.primaryKey).toBe('(workspace_id, epoch, event_id)')

    const auditHeadTable = projection.tables.find(table => table.name === 'audit_head')
    expect(auditHeadTable).toBeDefined()
    expect(auditHeadTable?.ddlNote).toContain('audit_domain/version')
    expect(auditHeadTable?.ddlNote).toContain('0000_foundation.sql')
  })

  it('verifies every source and test anchor exists on disk with valid line numbers and deterministic output', () => {
    expect(projection.sourceAnchors.length).toBeGreaterThan(0)
    expect(projection.stats.codeAnchorCount).toBeGreaterThan(0)
    expect(projection.stats.testAnchorCount).toBeGreaterThan(0)
    expect(projection.stats.codeAnchorCount + projection.stats.testAnchorCount).toBe(
      projection.sourceAnchors.length,
    )

    for (const anchor of projection.sourceAnchors) {
      expect(existsSync(resolve(REPO_ROOT, anchor.path)), `Missing anchor file: ${anchor.path}`).toBe(true)
      expect(anchor.lineNumber).toBeGreaterThanOrEqual(1)
      expect(anchor.lineNumber).toBeLessThanOrEqual(anchor.totalLines)
    }

    const secondRun = extractCommandMechanismProjection(REPO_ROOT)
    expect(JSON.stringify(secondRun)).toBe(JSON.stringify(projection))

    const serialized = JSON.stringify(projection)
    for (const check of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(check.pattern.test(serialized), `Forbidden pattern matched: ${check.label}`).toBe(false)
    }
    for (const prefix of FORBIDDEN_PUBLIC_PREFIXES) {
      expect(serialized.includes(prefix), `Forbidden prefix leaked: ${prefix}`).toBe(false)
    }
    expect(serialized).not.toContain('/prototype/')
    expect(serialized).not.toContain('/clinmesh/')
  })
})

describe('CommandMechanismView', () => {
  it('renders inside PortalShell with authoritative doc links and switches across all 5 orthogonal tabs', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/architecture/mechanisms/command-pipeline']}>
        <CommandMechanismView data={projection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // PortalShell frame & direct links to the 3 authoritative architecture long-form docs
    const shell = screen.getByRole('region', { name: 'ClinMesh 交互投影视图：mechanism-command-pipeline' })
    expect(shell).toBeTruthy()

    const docsNav = within(shell).getByRole('navigation', { name: '受控 Command 机制三篇权威架构长文' })
    const docLinks = within(docsNav).getAllByRole('link')
    expect(docLinks.map(link => link.getAttribute('href'))).toStrictEqual([
      '/architecture/fhir-and-commands',
      '/architecture/storage',
      '/architecture/security-and-reliability',
    ])

    // Tab 1: Concept Architecture SVG + inspector selection
    expect(screen.getByRole('tab', { name: /① 概念架构图/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('region', { name: '架构模块边界说明：CommandExecutor 原子内核' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '检视模块：HTTP 入口与 IdentityService' }))
    expect(screen.getByRole('region', { name: '架构模块边界说明：HTTP 入口与 IdentityService' })).toBeTruthy()

    // Tab 2: End-to-End Sequence Diagrams (MermaidDiagram)
    await user.click(screen.getByRole('tab', { name: /② 端到端时序图/ }))
    await waitFor(() => {
      expect(screen.getByTestId('mock-mermaid-svg')).toBeTruthy()
    })
    expect(screen.getByText(/受控 Command 正常写入/)).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: '幂等重放与冲突分支' }))
    expect(screen.getByText(/同一 Idempotency-Key 的三类分支/)).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: '断网未知与对账恢复' }))
    expect(screen.getByText(/结果未知后的两层恢复路径/)).toBeTruthy()

    // Tab 3: Persistent SQLite Tables & Columns search/filter
    await user.click(screen.getByRole('tab', { name: /③ 持久化表与字段 \(9\)/ }))
    expect(screen.getByText('command_receipt')).toBeTruthy()
    expect(screen.getByText('outbox_event')).toBeTruthy()
    const tableSearch = screen.getByLabelText('搜索表名或字段名')
    await user.type(tableSearch, 'audit_head')
    expect(screen.getByText('audit_head')).toBeTruthy()
    expect(screen.queryByText('outbox_event')).toBeNull()
    await user.click(screen.getByRole('button', { name: /audit_head/ }))
    expect(screen.getByText(/audit_domain\/version/)).toBeTruthy()

    // Tab 4: Failure & Recovery Dual-Filter Decision Matrix
    await user.click(screen.getByRole('tab', { name: /④ 失败与恢复决策矩阵/ }))
    expect(screen.getByText('IDEMPOTENCY_KEY_REUSED')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'ambiguous' }))
    expect(screen.getByText(/outcome: ambiguous/)).toBeTruthy()
    expect(screen.queryByText('IDEMPOTENCY_KEY_REUSED')).toBeNull()
    await user.click(screen.getByRole('radio', { name: '有界重试' }))
    expect(screen.getByText('当前失败类别与恢复策略组合下无匹配项。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重置失败矩阵筛选' }))
    expect(screen.getByText('IDEMPOTENCY_KEY_REUSED')).toBeTruthy()

    // Tab 5: 6-Layer Verified Source & Test Map
    await user.click(screen.getByRole('tab', { name: /⑤ 源码与测试地图/ }))
    expect(screen.getByText('契约目录层 (packages/contracts)')).toBeTruthy()
    expect(screen.getByText('HTTP 入口与身份门禁 (app.ts / identity)')).toBeTruthy()
    expect(screen.getByText('CommandExecutor 核心与业务命令')).toBeTruthy()
    expect(screen.getByText('SQLite 存储、仓储与迁移')).toBeTruthy()
    expect(screen.getByText('异步 Outbox 租约调度')).toBeTruthy()
    expect(screen.getByText('自动化测试验证 (apps/server/tests)')).toBeTruthy()

    const execAnchor = projection.sourceAnchors.find(anchor => anchor.id === 'cmd-execute')
    expect(execAnchor).toBeDefined()
    const execLink = screen.getByRole('link', {
      name: `apps/server/src/application/command-executor.ts#L${execAnchor?.lineNumber}`,
    })
    expect(execLink.getAttribute('href')).toContain(TEST_META.repositoryRef)
  })
})
