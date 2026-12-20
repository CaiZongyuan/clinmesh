import { createContext, useContext, useState, type ReactNode } from 'react'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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

import { MemoryRouter } from '@rspress/core/runtime'
import { extractDesignSystemProjection } from '../../../scripts/extractors/extract-design-system.ts'
import { FORBIDDEN_OUTPUT_PATTERNS, isForbiddenPublicSource } from '../../../public-manifest.ts'
import type { PortalBuildMeta } from '../source-link.tsx'
import { DesignWorkbench } from './design-workbench.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: 'abcdef1234567890abcdef1234567890abcdef12',
  generatedAtRef: 'abcdef123456',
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

describe('extractDesignSystemProjection', () => {
  it('scans >=60 real @clinmesh/ui components and 3 @clinmesh/web clinical components deterministically without A/B/D residue', () => {
    const first = extractDesignSystemProjection(REPO_ROOT)
    const second = extractDesignSystemProjection(REPO_ROOT)

    expect(JSON.stringify(first)).toBe(JSON.stringify(second))

    expect(first.stats.uiComponentCount).toBeGreaterThanOrEqual(60)
    expect(first.stats.clinicalComponentCount).toBe(3)
    expect(first.stats.totalCount).toBe(first.components.length)
    expect(first.stats.interactiveStageCount).toBe(14)

    const clinicalSlugs = first.components
      .filter(item => item.sourcePackage === '@clinmesh/web')
      .map(item => item.slug)
    expect(clinicalSlugs).toEqual([
      'encounter-completion-checklist',
      'outpatient-order-gate',
      'patient-banner',
    ])

    // Every component must have real exports, POSIX relative sourcePath, and pass safety guards
    for (const item of first.components) {
      expect(item.exports.length).toBeGreaterThan(0)
      expect(item.lineCount).toBeGreaterThan(0)
      expect(item.sourcePath.includes('\\')).toBe(false)
      expect(isForbiddenPublicSource(item.sourcePath)).toBe(false)
    }

    // Spot-check live @ui-sdk primitive and guard detection
    const dialog = first.components.find(item => item.slug === 'dialog')
    expect(dialog?.uiSdkPrimitive).toBe('@ui-sdk/react/dialog')
    expect(dialog?.hasPendingGuard).toBe(true)

    const passwordInput = first.components.find(item => item.slug === 'password-input')
    expect(passwordInput?.hasAgentContract).toBe(true)

    // Ensure A/B/D prototype fields are completely pruned and no forbidden output patterns leak
    const serialized = JSON.stringify(first)
    expect('colorTokens' in first).toBe(false)
    expect('lintRules' in first).toBe(false)
    expect('agentUsageStats' in first).toBe(false)
    for (const check of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(check.pattern.test(serialized), check.label).toBe(false)
    }
  })
})

describe('DesignWorkbench', () => {
  const projection = extractDesignSystemProjection(REPO_ROOT)

  it('renders PortalShell, /ui/design link, clinical suite fixtures, theme/viewport/font controls, and reset', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MemoryRouter initialEntries={['/ui/']}>
        <DesignWorkbench data={projection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // PortalShell frame & direct PortalLink to /ui/design
    const shell = container.querySelector('[data-portal-view="ui-storybook"]')
    expect(shell).not.toBeNull()
    const designDocLink = screen.getByRole('link', { name: /临床 UI 设计合同与 Token 规范/ })
    expect(designDocLink.getAttribute('href')).toBe('/ui/design')

    // Default clinical suite displays synthetic patient and clinical components
    expect(screen.getByText('林建国（合成样例）')).toBeTruthy()
    expect(screen.getByText(/OutpatientOrderGateGuidance（开单前置门禁）/)).toBeTruthy()
    expect(screen.getByText(/EncounterCompletionChecklist（七项完诊门禁检查单）/)).toBeTruthy()
    expect(screen.getByText(/高敏肌钙蛋白 I 报告已签发/)).toBeTruthy()

    // Toggle OutpatientOrderGateGuidance preset to ready
    await user.click(screen.getByRole('button', { name: '门禁已满足（放行）' }))
    expect(screen.getByText(/门禁已通过：首版病历已签署且存在有效主诊断/)).toBeTruthy()

    // Toggle EncounterCompletionChecklist to all 7 complete and then empty draft
    await user.click(screen.getByRole('button', { name: '全部七项通过（可完诊）' }))
    expect(screen.queryByText(/高敏肌钙蛋白 I 报告已签发/)).toBeNull()
    expect(screen.getAllByLabelText('已完成')).toHaveLength(7)

    await user.click(screen.getByRole('button', { name: '初诊草稿态（多项未完）' }))
    expect(screen.getByText(/尚无已签署门诊病历/)).toBeTruthy()

    // Canvas theme, viewport, and font scale controls
    const stage = screen.getByTestId('workbench-preview-stage')
    expect(stage.getAttribute('data-preview-theme')).toBe('light')

    await user.click(screen.getByRole('button', { name: /切换舞台主题/ }))
    expect(stage.getAttribute('data-preview-theme')).toBe('dark')
    expect(stage.className).toContain('dark')

    await user.click(screen.getByLabelText('375px 窄屏视口'))
    expect(stage.className).toContain('max-w-[375px]')

    await user.click(screen.getByText('125%'))
    expect(stage.getAttribute('data-font-size')).toBe('large')

    // Reset restores light theme, full viewport, default font scale, and initial blocked state
    await user.click(screen.getByRole('button', { name: '重置状态' }))
    expect(stage.getAttribute('data-preview-theme')).toBe('light')
    expect(stage.getAttribute('data-font-size')).toBeNull()
    expect(stage.className).toContain('max-w-full')
    expect(screen.getByText(/高敏肌钙蛋白 I 报告已签发/)).toBeTruthy()
    expect(screen.getByText(/已重置为初始合成状态/)).toBeTruthy()
  })

  it('switches between EncounterCompletionChecklist, Button live props, and scanned contract inspection', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/ui/']}>
        <DesignWorkbench data={projection} meta={TEST_META} />
      </MemoryRouter>,
    )

    // Switch to focused EncounterCompletionChecklist
    await user.click(screen.getByRole('button', { name: 'EncounterCompletionChecklist' }))
    expect(screen.getByText(/高敏肌钙蛋白 I 报告已签发/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '全部七项通过（可完诊）' }))
    expect(screen.getAllByLabelText('已完成')).toHaveLength(7)

    // Switch to Button and mutate variant prop; live JSX snippet updates
    await user.click(screen.getByRole('button', { name: 'Button' }))
    await user.click(screen.getByRole('button', { name: 'destructive' }))
    expect(screen.getByText(/variant="destructive"/)).toBeTruthy()

    // Search tree for a non-interactive scanned component (data-table) and inspect its real contract
    const filterInput = screen.getByLabelText('筛选组件树')
    await user.type(filterInput, 'data-table')
    await user.click(screen.getByText('DataTable'))
    expect(screen.getByText('@clinmesh/ui/components/data-table')).toBeTruthy()
    expect(screen.getByText('契约检视')).toBeTruthy()
  })

  it('honors ?component= URL deep links and mounts cleanly without a Router wrapper', () => {
    render(
      <MemoryRouter initialEntries={['/ui/?component=encounter-completion-checklist']}>
        <DesignWorkbench data={projection} meta={TEST_META} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/EncounterCompletionChecklist（七项完诊门禁检查单）/)).toBeTruthy()
    expect(screen.queryByText('林建国（合成样例）')).toBeNull()

    cleanup()

    render(<DesignWorkbench data={projection} meta={TEST_META} />)
    expect(screen.getByText('林建国（合成样例）')).toBeTruthy()
  })
})
