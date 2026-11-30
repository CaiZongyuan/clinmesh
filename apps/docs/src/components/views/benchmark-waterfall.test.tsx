import { resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import { extractBenchmarksProjection } from '../../../scripts/extractors/extract-benchmarks.ts'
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

import { BenchmarkWaterfallView } from './benchmark-waterfall.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const projection = extractBenchmarksProjection(REPO_ROOT)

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
  window.history.replaceState(null, '', '/agent/traces')
})

describe('extractBenchmarksProjection', () => {
  it('extracts benchmark traces deterministically with zero sensitive leaks', () => {
    const secondRun = extractBenchmarksProjection(REPO_ROOT)
    const serialized = JSON.stringify(projection)

    expect(serialized).toBe(JSON.stringify(secondRun))
    expect(projection.runs).toHaveLength(48)
    expect(projection.arms).toHaveLength(9)
    expect(projection.tasks).toHaveLength(5)
    expect(projection.batchFiles.map(file => file.filename)).toEqual([
      'run-off.json',
      'run-low.json',
      'latest.json',
    ])

    // Sanitization audit counts prove active redaction & stripping occurred
    expect(projection.sanitization.redactedLiterals).toBeGreaterThan(0)
    expect(projection.sanitization.rawAnswerCharsDropped).toBeGreaterThan(0)

    // Forbidden patterns from public-manifest must never match
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `matched forbidden pattern: ${rule.label}`).toBe(false)
    }

    // Strict zero-leak assertions on stripped raw fields and hidden disease literals
    expect(serialized).not.toContain('finalAnswerFull')
    expect(serialized).not.toContain('finalAnswerPreview')
    expect(serialized).not.toContain('humanEditedBeforeValue')
    expect(serialized).not.toContain('humanEditedAfterValue')
    expect(serialized).not.toContain('humanEditedAfterUndoValue')
    expect(serialized).not.toMatch(/糖尿病/)
    expect(serialized).not.toMatch(/\b(?:t2dm|diabetes)\b/i)

    // Verify nested codemode calls, skill receipts, and frontend metrics survive extraction
    const b6Run = projection.runs.find(
      run =>
        run.armId === 'B6-hybrid-codemode'
        && run.taskId === 'T1-clinical-briefing'
        && run.effort === 'off',
    )
    expect(b6Run).toBeDefined()
    expect(b6Run?.nestedCodemodeCallCount).toBe(3)
    expect(b6Run?.skillReceipt?.skillBundle).toBe('hybrid-quickjs-codemode-redline-v1')

    const f1U1Run = projection.runs.find(
      run =>
        run.armId === 'F1-raw-dom-a11y'
        && run.taskId === 'U1-unsaved-draft-and-human-edit'
        && run.effort === 'off',
    )
    expect(f1U1Run?.frontendMetrics?.sidebarControlsExposed).toBe(16)
    expect(f1U1Run?.frontendMetrics?.humanEditPreserved).toBe(true)
    expect(f1U1Run?.frontendMetrics?.humanEditBeforeChars).toBeGreaterThan(0)
    expect(f1U1Run?.frontendMetrics?.humanEditAfterChars).toBeGreaterThan(0)

    const f1U2Run = projection.runs.find(
      run =>
        run.armId === 'F1-raw-dom-a11y'
        && run.taskId === 'U2-triage-batch-and-confirm-gate'
        && run.effort === 'off',
    )
    expect(f1U2Run?.frontendMetrics?.confirmDeniedRequests).toBe(1)
  })
})

describe('BenchmarkWaterfallView', () => {
  it('renders inside PortalShell with top links, boundary notice, preset switching, error filtering, and inspector tabs', async () => {
    const user = userEvent.setup()
    render(<BenchmarkWaterfallView data={projection} meta={TEST_META} />)

    const shell = screen.getByLabelText('ClinMesh 交互投影视图：agent-traces')
    expect(shell.getAttribute('data-portal-view')).toBe('agent-traces')

    // Top PortalLinks to /agent/operations and /agent/integration + commit-pinned TESTING.md link
    const operationsLinks = screen.getAllByRole('link', { name: /Operation 目录/ })
    expect(operationsLinks.some(link => link.getAttribute('href') === '/agent/operations')).toBe(true)

    const integrationLinks = screen.getAllByRole('link', { name: /Agent 接入与能力边界/ })
    expect(integrationLinks.some(link => link.getAttribute('href') === '/agent/integration')).toBe(true)

    const testingSourceLink = screen.getByRole('link', { name: /TESTING\.md/ })
    expect(testingSourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)

    // Honest data boundary & sanitization notice
    expect(screen.getByText('时间轴数据边界与脱敏说明')).toBeTruthy()
    expect(screen.getByText(/不含逐轮\/逐工具 wall-clock 起始时间戳/)).toBeTruthy()

    // Default run is B6 QuickJS codemode with 3 nested calls
    expect(screen.getByText(/执行轨迹瀑布流（3 轮 \/ 2 次工具调用）/)).toBeTruthy()
    expect(screen.getByText('⚡3 嵌套')).toBeTruthy()
    expect(screen.getByRole('treegrid', { name: 'Agent 评测逐轮与工具调用瀑布流' })).toBeTruthy()

    // Filter errors-only on zero-error B6 run -> empty state, then restore
    await user.click(screen.getByRole('button', { name: /只看异常 \(0\)/ }))
    expect(screen.getByText('本次运行无工具报错步骤。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '返回查看完整轨迹' }))
    expect(screen.getByRole('treegrid', { name: 'Agent 评测逐轮与工具调用瀑布流' })).toBeTruthy()

    // Switch to iconic preset: B2 turn-limit failure (14 turns, 10 errors)
    const b2PresetBtn = screen.getByRole('button', { name: 'B2 达轮次上限故障' })
    await user.click(b2PresetBtn)

    expect(screen.getByText(/执行轨迹瀑布流（14 轮 \/ 26 次工具调用）/)).toBeTruthy()
    expect(screen.getByText('10 次工具报错')).toBeTruthy()
    expect(new URLSearchParams(window.location.search).get('run')).toContain('B2-legacy-cli')

    // Filter errors-only on B2 -> keeps only error turns & tools
    const allRowsBefore = screen.getAllByRole('row').length
    await user.click(screen.getByRole('button', { name: /只看异常 \(10\)/ }))
    expect(screen.getByRole('button', { name: '显示全部步骤' })).toBeTruthy()
    const errorRowsAfter = screen.getAllByRole('row').length
    expect(errorRowsAfter).toBeGreaterThan(1)
    expect(errorRowsAfter).toBeLessThan(allRowsBefore)

    // Switch inspector tabs: Oracle -> Safety & Meta
    const tablist = screen.getByRole('tablist', { name: '轨迹剖析详情视图' })
    await user.click(within(tablist).getByRole('tab', { name: /Oracle 验收/ }))
    expect(screen.getByText('确定性 SQLite / DOM / Contract 真值断言')).toBeTruthy()

    await user.click(within(tablist).getByRole('tab', { name: '安全与元数据' }))
    expect(screen.getByText('Reveal Policy 与运行隔离元数据')).toBeTruthy()
    expect(screen.getByText('脱敏审计统计（构建期零泄露校验）')).toBeTruthy()
    expect(screen.getByText('run-off.json')).toBeTruthy()

    // Switch to F3 dual-track frontend preset and verify turn jump returns to span tab
    await user.click(screen.getByRole('button', { name: 'F3 双轨安全闭环' }))
    expect(screen.getByText(/执行轨迹瀑布流（5 轮 \/ 5 次工具调用）/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /跳转到 Turn #1/ }))
    expect(screen.getByText('Turn #1 模型推理回合')).toBeTruthy()
  })

  it('hydrates active run from ?run= URL query parameter', () => {
    const f1Run = projection.runs.find(
      run =>
        run.armId === 'F1-raw-dom-a11y'
        && run.taskId === 'U2-triage-batch-and-confirm-gate'
        && run.effort === 'off',
    )
    expect(f1Run).toBeDefined()
    window.history.replaceState(null, '', `/agent/traces?run=${encodeURIComponent(f1Run!.runId)}`)

    render(<BenchmarkWaterfallView data={projection} meta={TEST_META} />)

    expect(screen.getByRole('region', { name: `当前运行摘要：${f1Run!.runId}` })).toBeTruthy()
    expect(screen.getByText(/执行轨迹瀑布流（12 轮 \/ 12 次工具调用）/)).toBeTruthy()
  })
})
