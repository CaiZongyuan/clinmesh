import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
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
  withBase: (path: string) => path,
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
      if (prefix === 'data/' || prefix === 'imaging-assets/' || prefix === 'pathology-assets/') {
        expect(serialized.includes(prefix), `Forbidden asset prefix leaked: ${prefix}`).toBe(false)
      }
    }
  })
})

describe('LandingPage interactive product narrative', () => {
  it('mounts the embedded live playable app window with space switcher, standalone link, and autoplay toggle', async () => {
    const user = userEvent.setup()
    render(<LandingPage meta={TEST_META} metrics={TEST_METRICS} />)

    expect(screen.getByRole('heading', { level: 1, name: /为医疗 Agent 打造的.*虚拟公立医院/ })).toBeTruthy()
    const iframe = screen.getByTitle('ClinMesh 实时交互工作台（零后端浏览器沙箱）') as HTMLIFrameElement
    expect(iframe.getAttribute('src')).toContain('/sandbox/?route=%2Fchat&mode=light&embed=1')
    expect(screen.getByRole('button', { name: '全屏对话' }).getAttribute('aria-current')).toBe('page')
    const liveApp = document.getElementById('try')!
    expect(within(liveApp).queryByText(/127\.0\.0\.1:51868/)).toBeNull()
    expect(within(liveApp).queryByText(/纯前端静态沙箱/)).toBeNull()

    // Switch embedded space shortcut -> active state & standalone link update
    const consultationBtn = screen.getByRole('button', { name: '门诊工作台' })
    await user.click(consultationBtn)
    expect(consultationBtn.getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: /独立窗口打开/ }).getAttribute('href')).toContain(
      '/sandbox/?route=%2Fconsultation&mode=light&embed=1',
    )

    // Toggle autoplay play / stop button
    const playBtn = screen.getByRole('button', { name: '播放演示' })
    expect(playBtn.getAttribute('aria-pressed')).toBe('false')
    await user.click(playBtn)
    const stopBtn = screen.getByRole('button', { name: '停止演示' })
    expect(stopBtn.getAttribute('aria-pressed')).toBe('true')
    await user.click(stopBtn)
    expect(screen.getByRole('button', { name: '播放演示' }).getAttribute('aria-pressed')).toBe('false')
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
    await user.click(screen.getByRole('button', { name: 'aVR' }))
    expect(screen.getByRole('img', { name: /aVR 导联/ })).toBeTruthy()
    const stCaliperBtn = screen.getByRole('button', { name: 'ST 标尺' })
    expect(stCaliperBtn.getAttribute('aria-pressed')).toBe('true')
    await user.click(stCaliperBtn)
    expect(stCaliperBtn.getAttribute('aria-pressed')).toBe('false')
    await user.click(screen.getByRole('radio', { name: '普通聊天回答' }))
    expect(screen.getByText('无法开单、无法触发门禁或产生费用')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '切回结构化环境' }))
    expect(screen.queryByText('无法开单、无法触发门禁或产生费用')).toBeNull()

    // Cartesia: node tabs drive the detail panel, including live catalog count
    await user.click(screen.getByRole('tab', { name: /Agent$/ }))
    const archPanel = screen.getByRole('tabpanel', { name: /Agent$/ })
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

  it('exercises PenguinHarness-inspired ecosystem specs, capability hub, pillars, RSI workbench, benchmarks, cases, and quickstart', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(<LandingPage meta={TEST_META} metrics={TEST_METRICS} />)

    // 1. Ecosystem specs matrix
    expect(screen.getByText('开箱本地部署')).toBeTruthy()
    expect(screen.getByText('本地 pi / claude / codex CLI')).toBeTruthy()

    // 2. Hospital OS Hub filtering & tile selection
    await user.click(screen.getByRole('button', { name: '5 大应用空间' }))
    expect(screen.getByRole('button', { name: /全屏聊天/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /全屏聊天/ }))
    expect(screen.getByText('全屏空间 · /chat')).toBeTruthy()

    // 3. DIY vs ClinMesh comparison & 3-pillar links
    expect(screen.getByText('每一块都要自己凑')).toBeTruthy()
    expect(screen.getByText('全院基础设施已就位')).toBeTruthy()
    expect(screen.getByRole('link', { name: /写入链路五维拆解/ }).getAttribute('href')).toBe('/architecture/mechanisms/command-pipeline')

    // 4. RSI Workbench (explicitly marked delivered base / planned automation)
    expect(screen.getByText('底座已交付 · RSI 演进中')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /医保与 DRG 审核/ }))
    expect(screen.getByText('进化趋势 · 医保与 DRG 审核')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'v1' }))
    expect(screen.getByText('52.0%')).toBeTruthy()

    // 5. Real Benchmark Comparison (Backend -> Frontend track switch + accessible responsive table)
    expect(screen.getByRole('region', { name: /后端操作面赛道/ })).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: /前端工作台协同赛道/ }))
    expect(screen.getByRole('region', { name: /前端工作台协同赛道/ })).toBeTruthy()
    expect(screen.getByText(/F3 Dual-Track/)).toBeTruthy()

    // 6. Typical synthetic scenarios carousel + latest implemented ADR updates
    expect(screen.getByText(/胸痛 NSTE-ACS → 同台造影转 PCI/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '下一个场景' }))
    expect(screen.getByText(/5 例心肾专病病例包/)).toBeTruthy()
    expect(screen.getByText('最新架构与能力动态')).toBeTruthy()

    // 7. Interactive Quickstart tabs + accessible copy button (never disabled, live region outside button)
    await user.click(screen.getByRole('tab', { name: '接入任务 Agent CLI' }))
    const copyBtn = screen.getByRole('button', { name: '复制命令' })
    await user.click(copyBtn)
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('pnpm clinmesh operations list'))
    expect(copyBtn.hasAttribute('disabled')).toBe(false)
    expect(screen.getByText(/已复制到剪贴板/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /GitHub 仓库/ }).getAttribute('href')).toBe('https://github.com/CaiZongyuan/clinmesh')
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
