import type { ReactNode } from 'react'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS, FORBIDDEN_PUBLIC_PREFIXES } from '../../public-manifest.ts'

vi.mock('@rspress/core/runtime', () => ({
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
  useDark: () => false,
}))

import { DocsPortalIndex, type LandingMetrics } from './docs-portal-index.tsx'
import { LandingPage } from './landing-page.tsx'
import { LANDING_FIXTURES, validateLandingFixtures } from './landing/landing-fixtures.ts'
import type { PortalBuildMeta } from './source-link.tsx'

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'issue-618-interactive-docs-ontology',
}

const TEST_METRICS: LandingMetrics = {
  objectCount: 14,
  actionCount: 18,
  ruleCount: 12,
  catalogOperationCount: 245,
  workspacePackageCount: 9,
  publicDocCount: 33,
}

let reducedMotion = true

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion') && reducedMotion,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  Element.prototype.scrollIntoView = function () {}
})

afterEach(() => {
  cleanup()
  reducedMotion = true
  vi.useRealTimers()
})

describe('landing-fixtures compliance & schema validation', () => {
  it('passes strict Zod validation and contains zero forbidden output patterns or private media paths', () => {
    const validated = validateLandingFixtures()
    expect(validated).toStrictEqual(LANDING_FIXTURES)
    expect(validated.heroTasks).toHaveLength(3)
    expect(validated.archNodes.map(n => n.id)).toStrictEqual(['patient', 'environment', 'agent', 'feedback', 'evaluation'])
    expect(validated.liveActors).toHaveLength(5)

    const serialized = JSON.stringify(validated)
    for (const check of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(check.pattern.test(serialized), `Forbidden pattern matched: ${check.label}`).toBe(false)
    }
    for (const prefix of FORBIDDEN_PUBLIC_PREFIXES) {
      if (prefix === 'imaging-assets/' || prefix === 'pathology-assets/') {
        expect(serialized.includes(prefix), `Forbidden asset prefix leaked: ${prefix}`).toBe(false)
      }
    }
  })
})

describe('LandingPage interactive product narrative', () => {
  it('runs the hero Agent task to the human gate, then approval ripples into downstream roles', async () => {
    const user = userEvent.setup()
    render(<LandingPage meta={TEST_META} metrics={TEST_METRICS} />)

    expect(screen.getByRole('heading', { level: 1, name: /为医疗 Agent 打造的.*虚拟公立医院/ })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '开单把关' }).getAttribute('aria-selected')).toBe('true')

    // Reduced motion: running jumps straight to the human-in-the-loop gate
    await user.click(screen.getByRole('button', { name: '运行任务' }))
    expect(screen.getByText('高风险医嘱等待原位批准')).toBeTruthy()
    expect(screen.getByText('你正在扮演负责医生 · Agent 无权自行批准')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '批准提交' }))
    expect(screen.getByText('新增待缴 ¥96.20')).toBeTruthy()
    expect(screen.getByText('批准人与版本已记录')).toBeTruthy()

    // Rerun then reject: zero downstream writes
    await user.click(screen.getByRole('button', { name: '重新运行' }))
    await user.click(screen.getByRole('button', { name: '驳回' }))
    expect(screen.getByText('医生驳回 · 零费用产生')).toBeTruthy()

    // Switching task resets to idle
    await user.click(screen.getByRole('tab', { name: '出院结算' }))
    expect(screen.getByRole('button', { name: '运行任务' })).toBeTruthy()
    expect(screen.getByText(/为 PCI 术后患者办理出院/)).toBeTruthy()
  })

  it('streams hero steps over time when motion is allowed', async () => {
    reducedMotion = false
    vi.useFakeTimers()
    render(<LandingPage meta={TEST_META} metrics={TEST_METRICS} />)
    act(() => { screen.getByRole('button', { name: '运行任务' }).click() })
    expect(screen.queryByText('核对过敏与肾功能')).toBeNull()
    act(() => { vi.advanceTimersByTime(800) })
    expect(screen.getByText('核对过敏与肾功能')).toBeTruthy()
    expect(screen.queryByText('高风险医嘱等待原位批准')).toBeNull()
    act(() => { vi.advanceTimersByTime(4000) })
    expect(screen.getByText('高风险医嘱等待原位批准')).toBeTruthy()
  })

  it('exercises collaboration POV, structured data, architecture nodes and evaluation reset', async () => {
    const user = userEvent.setup()
    render(<LandingPage meta={TEST_META} metrics={TEST_METRICS} />)

    // Liveblocks: role POV marks other roles' rows read-only; reduced motion steps beats manually
    const cashierPov = screen.getByRole('button', { name: '李芳 · 收费员' })
    await user.click(cashierPov)
    expect(cashierPov.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByLabelText('只读').length).toBe(5)
    await user.click(screen.getByRole('button', { name: '全院视角' }))
    expect(screen.queryAllByLabelText('只读')).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: '下一步' }))
    const table = screen.getByRole('table', { name: '共享就诊状态' })
    expect(within(table).getByText('待缴 ¥96.20')).toBeTruthy()

    // Thesys: real @clinmesh/web components + structured cards + chat contrast
    expect(screen.getAllByText('林建国（合成样例）').length).toBeGreaterThan(0)
    expect(screen.getByText('开单前须先签署首版病历并确认主诊断')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /去签署首版病历/ }))
    expect(screen.getByText(/跳转到病历区继续签署/)).toBeTruthy()
    expect(screen.getByText('高敏肌钙蛋白 I')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '骨窗' }))
    expect(screen.getByRole('img', { name: /骨窗/ })).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: '普通聊天回答' }))
    expect(screen.getByText('无法开单、无法触发门禁或产生费用')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '切回结构化环境' }))
    expect(screen.queryByText('无法开单、无法触发门禁或产生费用')).toBeNull()

    // Cartesia: node tabs drive the detail panel, including live catalog count
    await user.click(screen.getByRole('tab', { name: /Agent$/ }))
    const archPanel = screen.getByRole('tabpanel')
    expect(within(archPanel).getByText('245')).toBeTruthy()
    expect(within(archPanel).getByText('项 Operation Catalog 操作')).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: /评测/ }))
    expect(screen.getByText('底座已交付 · 评测演进中')).toBeTruthy()

    // Evaluation: evidence accordion + clean epoch reset
    expect(screen.getByText('开单前置门禁拒绝，数据库零副作用')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /误开含青霉素药物/ }))
    expect(screen.getByText('药事硬红线拦截，不可绕过')).toBeTruthy()
    expect(screen.getByText('洁净世代 #1')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重置同一病例' }))
    expect(screen.getByText('洁净世代 #2')).toBeTruthy()
    expect(screen.queryByText('药事硬红线拦截，不可绕过')).toBeNull()

    // Footer compliance & developer off-ramp
    expect(screen.getByText('定位与数据合规声明')).toBeTruthy()
    expect(screen.getByRole('link', { name: '文档总览与研发指标' }).getAttribute('href')).toBe('/docs/')
  })
})

describe('DocsPortalIndex migrated developer overview', () => {
  it('renders all 6 architecture metrics, 3 explorer cards, 4 pillars, and 4 role reading paths', () => {
    render(<DocsPortalIndex meta={TEST_META} metrics={TEST_METRICS} />)

    expect(screen.getByText('门诊核心对象（M1）')).toBeTruthy()
    expect(screen.getByText('245')).toBeTruthy()
    expect(screen.getByText('白名单公开权威文档')).toBeTruthy()
    expect(screen.getByText('核心交互式探索入口')).toBeTruthy()
    expect(screen.getByText('系统设计支柱')).toBeTruthy()
    expect(screen.getByText('按角色快速开始')).toBeTruthy()
    expect(screen.getByText('新加入开发者')).toBeTruthy()
    expect(screen.getByText('后端与 Agent 维护者')).toBeTruthy()
  })
})
