import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
} from '../../../public-manifest.ts'
import { extractDecisionsProjection, type DecisionRecord } from '../../../scripts/extractors/extract-decisions.ts'
import { compactDecisions, expandDecisions } from '../../lib/decisions-projection.ts'
import type { PortalBuildMeta } from '../source-link.tsx'

vi.mock('@rspress/core/runtime', () => ({
  useInRouterContext: () => true,
  Link: ({
    to,
    className,
    title,
    children,
  }: {
    readonly to: string
    readonly className?: string
    readonly title?: string
    readonly children?: ReactNode
  }) => (
    <a className={className} href={to} title={title}>
      {children}
    </a>
  ),
}))

import { DecisionsTimeline } from './decisions-timeline.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const projection = extractDecisionsProjection(REPO_ROOT)

const firstTestingAdr = projection.decisions.find(d => d.category === 'testing' && d.modules.length > 0)!
const viewDecisions = projection.decisions.filter(d =>
  d.portalRoute !== undefined || d.id === firstTestingAdr.id || JSON.stringify(d).includes('完诊门禁'),
)
const countCategories = (decisions: readonly DecisionRecord[]) => ({
  architecture: decisions.filter(d => d.category === 'architecture').length,
  feature: decisions.filter(d => d.category === 'feature').length,
  'bug-fix': decisions.filter(d => d.category === 'bug-fix').length,
  simplification: decisions.filter(d => d.category === 'simplification').length,
  process: decisions.filter(d => d.category === 'process').length,
  testing: decisions.filter(d => d.category === 'testing').length,
})
function decisionViewProjection(viewDecisions: readonly DecisionRecord[]) {
  const viewIds = new Set(viewDecisions.map(d => d.id))
  return compactDecisions({
    decisions: viewDecisions.map(d => ({
      ...d,
      refs: d.refs.filter(ref => viewIds.has(ref.to)),
    })),
    modules: projection.modules.map(module => ({
      ...module,
      count: viewDecisions.filter(d => [...d.modules, ...d.contracts].includes(module.id)).length,
    })).filter(module => module.count > 0),
    months: projection.months.map(month => {
      const decisions = viewDecisions.filter(d => d.month === month.id)
      return { ...month, count: decisions.length, byCategory: countCategories(decisions) }
    }).filter(month => month.count > 0),
    stats: {
      total: viewDecisions.length,
      curatedCount: viewDecisions.filter(d => d.portalRoute !== undefined).length,
      totalEdges: viewDecisions.reduce((sum, d) => sum + d.refs.filter(ref => viewIds.has(ref.to)).length, 0),
      connectedCount: new Set(viewDecisions.flatMap(d =>
        d.refs.filter(ref => viewIds.has(ref.to)).flatMap(ref => [d.id, ref.to]),
      )).size,
      byCategory: countCategories(viewDecisions),
    },
  })
}
const viewProjection = decisionViewProjection(viewDecisions)

beforeAll(() => {
  if (typeof HTMLElement !== 'undefined') {
    Element.prototype.scrollIntoView = function () {}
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

describe('extractDecisionsProjection', () => {
  it('round-trips every decision field and aggregate through the published JSON format', () => {
    const json = JSON.stringify(compactDecisions(projection))
    expect(expandDecisions(JSON.parse(json))).toStrictEqual(projection)
  })

  it('strictly projects only implemented decisions, excludes proposed/rejected, annotates 8 curated pages, and stays deterministic under 500 KB', () => {
    const secondRun = extractDecisionsProjection(REPO_ROOT)
    const fullJson = JSON.stringify(projection)
    expect(fullJson).toBe(JSON.stringify(secondRun))
    const json1 = JSON.stringify(compactDecisions(projection))
    const json2 = JSON.stringify(compactDecisions(secondRun))

    // Strict byte-for-byte determinism
    expect(json1).toBe(json2)

    // Compact JSON budget (< 500 KB)
    const byteSize = Buffer.byteLength(json1, 'utf8')
    expect(byteSize).toBeLessThan(500 * 1024)

    // Non-empty implemented corpus
    expect(projection.decisions.length).toBeGreaterThan(50)
    expect(projection.stats.total).toBe(projection.decisions.length)

    // Curated full-text portal routes match PUBLIC_DOC_PAGES (8 implemented Agent Notes)
    const expectedCurated = PUBLIC_DOC_PAGES.filter(p => p.source.startsWith('docs/decisions/implemented/'))
    expect(expectedCurated).toHaveLength(8)
    expect(projection.stats.curatedCount).toBe(expectedCurated.length)
    for (const page of expectedCurated) {
      const found = projection.decisions.find(d => d.path === page.source)
      expect(found?.portalRoute).toBeDefined()
      expect(found?.portalRoute?.startsWith('/architecture/decisions/')).toBe(true)
    }

    // Security invariants on every record, edge, and verified path
    const implementedIds = new Set(projection.decisions.map(d => d.id))
    for (const adr of projection.decisions) {
      expect(adr.status).toBe('implemented')
      expect(adr.path.startsWith('docs/decisions/implemented/')).toBe(true)
      expect(adr.path.includes('proposed/')).toBe(false)
      expect(adr.path.includes('rejected/')).toBe(false)
      expect(isForbiddenPublicSource(adr.path)).toBe(false)

      for (const ref of adr.refs) {
        expect(implementedIds.has(ref.to)).toBe(true)
      }
      for (const p of adr.paths) {
        expect(isForbiddenPublicSource(p)).toBe(false)
        expect(existsSync(resolve(REPO_ROOT, p))).toBe(true)
      }
    }

    // Zero forbidden output pattern matches
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(fullJson), `Matched forbidden pattern: ${rule.label}`).toBe(false)
      expect(rule.pattern.test(json1), `Matched forbidden pattern: ${rule.label}`).toBe(false)
    }
  })

  it('projects the outpatient single-track owner with signing, recovery and prescription migration alternatives', () => {
    const note = projection.decisions.find(decision => decision.id === '2026-12-10-outpatient-shared-single-track-editing')
    expect(note?.status).toBe('implemented')
    expect(note).toBeDefined()
    const decision = readFileSync(resolve(REPO_ROOT, note!.path), 'utf8')
    for (const invariant of ['跨区', '串行', '显式重试', '无需用药', '原行身份', '源键']) expect(decision).toContain(invariant)
    expect(decision).toContain('双药')
    expect(note?.sections.alternatives?.summary).toContain('保留私稿与独立签署：继续存在双来源，无法保证跨区签批看见最新输入。')
    expect(note?.sections.consequences?.summary).toContain('TanStack Query')
  })

  it('keeps summaries and unique structured details without repeating bullets already covered by summaries', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'clinmesh-decisions-compact-'))
    try {
      const implDir = join(tmpRoot, 'docs/decisions/implemented/architecture')
      mkdirSync(implDir, { recursive: true })
      writeFileSync(
        join(implDir, '2026-12-10-compact-decision.md'),
        [
          '# Agent Note: Compact Decision',
          '',
          'Status: implemented',
          '',
          '## Problem',
          '语料增长使投影接近预算。',
          '',
          '## Decision',
          '采用统一数据源。',
          '',
          '- 采用统一数据源。',
          '- 保留离线搜索与引用跳转。',
          '',
          '## Alternatives considered',
          '- 放宽预算会失去体积约束。',
          '- 重复全文会扩大投影。',
          '',
          '## Consequences',
          '摘要与独有要点完整保留。',
          '',
        ].join('\n'),
        'utf8',
      )

      const result = extractDecisionsProjection(tmpRoot)
      expect(result.decisions).toHaveLength(1)
      expect(result.decisions[0]?.sections).toEqual({
        problem: { summary: '语料增长使投影接近预算。', points: [] },
        decision: { summary: '采用统一数据源。', points: ['保留离线搜索与引用跳转。'] },
        alternatives: { summary: '放宽预算会失去体积约束。 重复全文会扩大投影。', points: [] },
        consequences: { summary: '摘要与独有要点完整保留。', points: [] },
      })
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('omits unused section counts and duplicate reverse citations while retaining original text counts and citation labels', () => {
    const byId = new Map(projection.decisions.map(adr => [adr.id, adr]))
    for (const adr of projection.decisions) {
      expect(adr.chars).toBeGreaterThan(0)
      expect(adr).not.toHaveProperty('refBy')
      for (const section of Object.values(adr.sections)) {
        expect(Object.keys(section).sort()).toEqual(['points', 'summary'])
        for (const point of section.points) {
          expect(section.summary).not.toContain(point)
        }
      }
      for (const ref of adr.refs) {
        expect(ref.section).not.toBe('')
        expect(byId.has(ref.to)).toBe(true)
      }
    }
    expect(projection.stats.totalEdges).toBe(
      projection.decisions.reduce((total, adr) => total + adr.refs.length, 0),
    )
  })

  it('never scans proposed/ or rejected/ directories and strips cross-links to forbidden sources', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'clinmesh-decisions-test-'))
    try {
      const implDir = join(tmpRoot, 'docs/decisions/implemented/architecture')
      const propDir = join(tmpRoot, 'docs/decisions/proposed/architecture')
      const rejDir = join(tmpRoot, 'docs/decisions/rejected/architecture')
      const memDir = join(tmpRoot, 'docs/memory')
      const pubDir = join(tmpRoot, 'docs/architecture')
      mkdirSync(implDir, { recursive: true })
      mkdirSync(propDir, { recursive: true })
      mkdirSync(rejDir, { recursive: true })
      mkdirSync(memDir, { recursive: true })
      mkdirSync(pubDir, { recursive: true })

      writeFileSync(join(memDir, 'secret-note.md'), '# Private Memory\n', 'utf8')
      writeFileSync(join(pubDir, 'system.md'), '# System\n', 'utf8')
      writeFileSync(
        join(propDir, '2026-11-30-unreleased-proposal.md'),
        '# Agent Note: Unreleased Secret Proposal\n\nStatus: proposed\n\n## Problem\nPrivate.\n',
        'utf8',
      )
      writeFileSync(
        join(rejDir, '2026-11-29-rejected-idea.md'),
        '# Agent Note: Rejected Idea\n\nStatus: rejected\n\n## Problem\nRejected.\n',
        'utf8',
      )
      writeFileSync(
        join(implDir, '2026-11-28-public-decision.md'),
        [
          '# Agent Note: Public Implemented Decision',
          '',
          'Status: implemented',
          '',
          '## Problem',
          'Need a safe boundary; see [System](../../../architecture/system.md) and [Memory](../../../memory/secret-note.md).',
          '',
          '## Decision',
          'Implemented cleanly; unrelated to [Proposed](../../proposed/architecture/2026-11-30-unreleased-proposal.md) or [Rejected](../../rejected/architecture/2026-11-29-rejected-idea.md).',
          '',
          '## Alternatives considered',
          '- **Bypass allowlist**: rejected.',
          '',
          '## Consequences',
          '- Public portal remains safe.',
          '',
        ].join('\n'),
        'utf8',
      )

      const result = extractDecisionsProjection(tmpRoot)
      expect(result.decisions).toHaveLength(1)
      expect(result.decisions[0]?.id).toBe('2026-11-28-public-decision')
      expect(result.decisions[0]?.refs).toEqual([])
      expect(result.decisions[0]?.paths).toEqual(['docs/architecture/system.md'])
      const serialized = JSON.stringify(result)
      expect(serialized).not.toContain('unreleased-proposal')
      expect(serialized).not.toContain('rejected-idea')
      expect(serialized).not.toContain('docs/memory/secret-note.md')
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('DecisionsTimeline', () => {
  it('renders PortalShell, monthly milestones, filters by category, and expands all four structured sections on click', async () => {
    const user = userEvent.setup()
    render(<DecisionsTimeline data={viewProjection} meta={TEST_META} />)

    // PortalShell provenance & entity hub jump
    expect(screen.getByText(/确定性投影 · 锁定提交 1234567890ab/)).toBeTruthy()
    expect(screen.getByRole('region', { name: '演进阶段总览' })).toBeTruthy()
    expect(screen.getByText(new RegExp(`${viewProjection.stats.total} 篇已落地决策`))).toBeTruthy()

    // Filter by category (`测试验证`)
    const testingBtn = screen.getByRole('button', { name: /测试验证/ })
    await user.click(testingBtn)
    expect(testingBtn.getAttribute('aria-pressed')).toBe('true')
    const testingCount = viewProjection.stats.byCategory.testing
    expect(
      screen.getByText(
        (_content, el) =>
          el?.tagName === 'SPAN'
          && el.textContent === `显示 ${testingCount} / ${viewProjection.stats.total} 篇已落地决策`,
      ),
    ).toBeTruthy()

    // Click the first testing decision to expand its 4 structured sections
    const cardToggle = screen.getByRole('button', { name: new RegExp(firstTestingAdr.title.slice(0, 12)) })
    if (cardToggle.getAttribute('aria-expanded') === 'false') {
      await user.click(cardToggle)
    }

    const detailPanel = screen.getByRole('region', { name: `决策详情：${firstTestingAdr.title}` })
    expect(within(detailPanel).getByText('01 问题与动机')).toBeTruthy()
    expect(within(detailPanel).getByText('02 核心决议')).toBeTruthy()
    expect(within(detailPanel).getByText('03 放弃的备选方案')).toBeTruthy()
    expect(within(detailPanel).getByText('04 后果与代价')).toBeTruthy()

    // Structured points and original text counts remain available after compacting the payload.
    await user.click(within(detailPanel).getByRole('button', {
      name: `展开结构化要点（原文 ${firstTestingAdr.chars} 字）`,
    }))
    for (const point of firstTestingAdr.sections.decision?.points ?? []) {
      expect(within(detailPanel).getByText(point)).toBeTruthy()
    }

    // Entity Hub deep link and commit-pinned SourceLink are present
    const entityLink = within(detailPanel).getByRole('link', { name: '实体枢纽反链' })
    expect(entityLink.getAttribute('href')).toBe(
      `/docs/entities?entity=${encodeURIComponent(`adr:${firstTestingAdr.id}`)}`,
    )
    const sourceLink = within(detailPanel).getByRole('link', { name: firstTestingAdr.path })
    expect(sourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)

    // Module reverse-filter via chip inside expanded panel
    const firstMod = firstTestingAdr.modules[0]!
    const modChip = within(detailPanel).getByRole('button', { name: `按模块 ${firstMod} 筛选时间线` })
    await user.click(modChip)
    expect(screen.getByRole('button', { name: '移除模块筛选' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '移除模块筛选' }))

    // Restore all categories and filter to curated full-text pages
    await user.click(screen.getByRole('button', { name: '全部分类' }))
    await user.click(screen.getByRole('radio', { name: /精选全文页/ }))
    expect(
      screen.getByText(
        (_content, el) =>
          el?.tagName === 'SPAN'
          && el.textContent === `显示 ${viewProjection.stats.curatedCount} / ${viewProjection.stats.total} 篇已落地决策`,
      ),
    ).toBeTruthy()

    const curatedAdr = projection.decisions.find(d => d.portalRoute !== undefined)!
    const curatedToggle = screen.getByRole('button', { name: new RegExp(curatedAdr.title.slice(0, 12)) })
    if (curatedToggle.getAttribute('aria-expanded') === 'false') {
      await user.click(curatedToggle)
    }
    const curatedPanel = screen.getByRole('region', { name: `决策详情：${curatedAdr.title}` })
    const portalDocLink = within(curatedPanel).getByRole('link', { name: '阅读精选全文页' })
    expect(portalDocLink.getAttribute('href')).toBe(curatedAdr.portalRoute)

    // Toggle sort order and search input
    await user.click(screen.getByRole('button', { name: /当前最新优先/ }))
    expect(screen.getByRole('button', { name: /当前时间正序/ })).toBeTruthy()

    // Search input highlights matched substring via HighlightText `<mark>`
    const searchInput = screen.getByRole('searchbox', { name: '搜索架构决策' })
    await user.click(searchInput)
    await user.paste('完诊门禁')
    const marks = document.querySelectorAll('mark')
    expect(marks.length).toBeGreaterThan(0)
    expect(Array.from(marks).some(el => el.textContent === '完诊门禁')).toBe(true)
  })

  it('derives all reverse citations in the original order and preserves jumps in both directions', async () => {
    const user = userEvent.setup()
    const target = projection.decisions.find(adr =>
      projection.decisions.filter(source => source.refs.some(ref => ref.to === adr.id)).length > 1,
    )!
    const sources = projection.decisions
      .filter(adr => adr.refs.some(ref => ref.to === target.id))
      .sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    window.history.replaceState(null, '', `/?adr=${encodeURIComponent(target.id)}`)

    const citationIds = new Set([target.id, ...sources.map(source => source.id)])
    const citationProjection = decisionViewProjection(projection.decisions.filter(adr => citationIds.has(adr.id)))
    render(<DecisionsTimeline data={citationProjection} meta={TEST_META} />)

    const panel = screen.getByRole('region', { name: `决策详情：${target.title}` })
    const reverseButtons = within(panel).getAllByRole('button', { name: /^跳转到反向引用决策：/ })
    expect(reverseButtons).toHaveLength(sources.length)
    expect(reverseButtons.length).toBeGreaterThan(1)
    expect(reverseButtons.map(button => button.getAttribute('aria-label'))).toEqual(
      sources.map(source => `跳转到反向引用决策：${source.title}`),
    )
    await user.click(reverseButtons[0]!)
    const sourcePanel = screen.getByRole('region', { name: `决策详情：${sources[0]!.title}` })
    await user.click(within(sourcePanel).getByRole('button', { name: `跳转到引用决策：${target.title}` }))
    expect(window.location.search).toBe(`?adr=${encodeURIComponent(target.id)}`)
    expect(screen.getByRole('region', { name: `决策详情：${target.title}` })).toBeTruthy()
  })

  it('honors ?adr= client deep link by focusing and expanding the requested decision', () => {
    const targetAdr = projection.decisions.find(d => d.id === '2026-10-20-registration-numbering-integrity')!
    window.history.replaceState(null, '', `/?adr=${encodeURIComponent(targetAdr.id)}`)

    render(<DecisionsTimeline data={viewProjection} meta={TEST_META} />)

    const panel = screen.getByRole('region', { name: `决策详情：${targetAdr.title}` })
    expect(within(panel).getByText('01 问题与动机')).toBeTruthy()
    expect(within(panel).getByRole('link', { name: '阅读精选全文页' }).getAttribute('href')).toBe(
      '/architecture/decisions/registration-numbering-integrity',
    )
  })
})
