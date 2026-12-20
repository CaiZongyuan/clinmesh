import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  isForbiddenPublicSource,
} from '../../../public-manifest.ts'
import {
  extractDecisionsProjection,
  type DecisionsProjection,
} from '../../../scripts/extractors/extract-decisions.ts'
import { extractDocSources } from '../../../scripts/extractors/extract-doc-sources.ts'
import {
  CURRENT_MAINLINE_ERA_ID,
  extractRoadmapTimelineProjection,
} from '../../../scripts/extractors/extract-roadmap.ts'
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

import { RoadmapTimelineView } from './roadmap-timeline.tsx'

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')

const TEST_META: PortalBuildMeta = {
  repositoryUrl: 'https://github.com/CaiZongyuan/clinmesh',
  repositoryRef: '1234567890abcdef1234567890abcdef12345678',
  generatedAtRef: '1234567890ab',
  branchHint: 'main',
}

const docSources = extractDocSources(REPO_ROOT)
const decisionsProjection = extractDecisionsProjection(REPO_ROOT)
const roadmapProjection = extractRoadmapTimelineProjection(docSources, decisionsProjection)
const viewAdrIds = new Set([
  ...roadmapProjection.plannedTracks.flatMap(track => track.relatedAdrIds),
  roadmapProjection.milestones.find(m => m.eraId === 'era-2026-08' && m.isKeyMilestone)!.id,
  roadmapProjection.milestones.find(m => m.eraId === 'era-2026-08' && !m.isKeyMilestone)!.id,
  roadmapProjection.milestones.find(m => m.category === 'testing')!.id,
])
const viewProjection = extractRoadmapTimelineProjection(docSources, {
  ...decisionsProjection,
  decisions: decisionsProjection.decisions.filter(adr => viewAdrIds.has(adr.id)),
})

beforeAll(() => {
  if (typeof HTMLElement !== 'undefined') {
    Element.prototype.getAnimations = () => []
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
})

describe('extractRoadmapTimelineProjection', () => {
  it('produces deterministic output, reuses DecisionsProjection without proposed/ leakage, and strictly separates implemented vs planned', () => {
    const secondRun = extractRoadmapTimelineProjection(docSources, decisionsProjection)
    const json1 = JSON.stringify(roadmapProjection)
    const json2 = JSON.stringify(secondRun)

    // Strict byte-for-byte determinism
    expect(json1).toBe(json2)

    // Zero duplicate scanning mismatch: mirrors every implemented decision
    expect(roadmapProjection.milestones).toHaveLength(decisionsProjection.decisions.length)
    expect(roadmapProjection.stats.implementedAdrCount).toBe(decisionsProjection.stats.total)
    expect(roadmapProjection.stats.keyMilestoneCount).toBeGreaterThanOrEqual(15)

    // Strictly parses all 8 planned tracks from docs/ROADMAP.md
    expect(roadmapProjection.plannedTracks).toHaveLength(8)
    expect(roadmapProjection.stats.plannedTrackCount).toBe(8)
    expect(roadmapProjection.stats.plannedNextCount).toBe(5)
    expect(roadmapProjection.stats.plannedLaterCount).toBe(3)

    // Parses ROADMAP boundaries & PRODUCT baseline summary
    expect(roadmapProjection.roadmapBoundaries.length).toBeGreaterThanOrEqual(3)
    expect(roadmapProjection.productBaseline.capabilities).toHaveLength(8)
    expect(roadmapProjection.productBaseline.entrySurfaces).toHaveLength(4)
    expect(roadmapProjection.stats.productCapabilityCount).toBe(8)
    expect(roadmapProjection.stats.entrySurfaceCount).toBe(4)

    // Clear implemented vs planned separation
    const milestoneIds = new Set<string>()
    for (const milestone of roadmapProjection.milestones) {
      expect(milestone.status).toBe('implemented')
      expect(milestone.path.startsWith('docs/decisions/implemented/')).toBe(true)
      expect(isForbiddenPublicSource(milestone.path)).toBe(false)
      milestoneIds.add(milestone.id)
    }

    for (const track of roadmapProjection.plannedTracks) {
      expect(track.status).toBe('planned')
      expect(milestoneIds.has(track.id)).toBe(false)
      for (const doc of track.docs) {
        expect(isForbiddenPublicSource(doc.path)).toBe(false)
      }
      for (const adrId of track.relatedAdrIds) {
        expect(milestoneIds.has(adrId)).toBe(true)
      }
    }

    // First ROADMAP row resolves Issue #618 and its implemented baseline ADR
    const docsV2 = roadmapProjection.plannedTracks[0]
    expect(docsV2?.title).toContain('交互式文档门户二期演进')
    expect(docsV2?.issues).toContain(618)
    expect(docsV2?.relatedAdrIds).toContain('2026-11-29-interactive-docs-ontology-portal')

    // Macro eras cleanly isolate complete / current / upcoming
    const currentEra = roadmapProjection.eras.find(e => e.id === CURRENT_MAINLINE_ERA_ID)
    expect(currentEra?.status).toBe('current')
    for (const era of roadmapProjection.eras) {
      if (era.status === 'complete') {
        expect(era.plannedCount).toBe(0)
        expect(era.adrCount).toBeGreaterThan(0)
      } else if (era.status === 'upcoming') {
        expect(era.adrCount).toBe(0)
        expect(era.plannedCount).toBeGreaterThan(0)
      }
    }

    // Zero proposed/rejected leakage, zero private file paths, zero forbidden output patterns
    expect(json1).not.toContain('proposed/')
    expect(json1).not.toContain('rejected/')
    expect(
      /(?:docs\/)?(?:memory|research|postmortem|decisions\/proposed|decisions\/rejected)\/[A-Za-z0-9._-]+/.test(json1),
    ).toBe(false)
    for (const cap of roadmapProjection.productBaseline.capabilities) {
      for (const doc of cap.docs) {
        expect(isForbiddenPublicSource(doc.path)).toBe(false)
      }
    }
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(json1), `Matched forbidden pattern: ${rule.label}`).toBe(false)
    }
  })

  it('strips links to docs/decisions/proposed/ and docs/research/ in synthetic ROADMAP.md and blocks forbidden decision paths', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'clinmesh-roadmap-test-'))
    try {
      mkdirSync(join(tmpRoot, 'docs/decisions/proposed/architecture'), { recursive: true })
      mkdirSync(join(tmpRoot, 'docs/research'), { recursive: true })
      mkdirSync(join(tmpRoot, 'docs/architecture'), { recursive: true })

      writeFileSync(
        join(tmpRoot, 'docs/decisions/proposed/architecture/2026-11-30-secret-plan.md'),
        '# Secret Proposed ADR\n',
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'docs/research/2026-11-30-private-research.md'),
        '# Private Research\n',
        'utf8',
      )
      writeFileSync(join(tmpRoot, 'docs/architecture/system.md'), '# System\n', 'utf8')
      writeFileSync(
        join(tmpRoot, 'docs/ROADMAP.md'),
        [
          '# 演进路线图',
          '',
          '## 规划方向总览',
          '',
          '| 方向 | 状态 | 核心目标与边界 | 关联追踪 |',
          '| --- | --- | --- | --- |',
          '| 测试规划轨道 | `planned` | 仅做方向索引，不在合同收敛前扩写 | [Issue #999](https://github.com/CaiZongyuan/clinmesh/issues/999)、[私密提案](decisions/proposed/architecture/2026-11-30-secret-plan.md)、[内部调研](research/2026-11-30-private-research.md)、[公开架构](architecture/system.md) |',
          '| 远期探索方向 | `planned` | 待立项远期探索 | 待立项（`planned`） |',
          '',
          '## 路线图与正式规格的边界',
          '',
          '- 仅记录 planned 方向。',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        join(tmpRoot, 'docs/PRODUCT.md'),
        [
          '# 项目介绍',
          '',
          '## ClinMesh 是什么',
          '',
          '合成医院仿真系统。',
          '',
          '## 能做什么',
          '',
          '| 业务线 | 主要岗位 | 当前能力与合同 owner |',
          '| --- | --- | --- |',
          '| 普通门诊 | 医生 | 门诊闭环见 [系统架构](architecture/system.md) |',
          '',
          '## 使用入口与协作形态',
          '',
          '| 入口 | 谁在使用 | 正式业务动作由谁提交 |',
          '| --- | --- | --- |',
          '| Web 工作台 | 人类医生（`features/*` + `plugins/*`） | 登录人类 |',
          '',
        ].join('\n'),
        'utf8',
      )

      const syntheticDecisions: DecisionsProjection = {
        decisions: [
          {
            id: '2026-11-28-safe-adr',
            path: 'docs/decisions/implemented/architecture/2026-11-28-safe-adr.md',
            date: '2026-11-28',
            month: '2026-11',
            category: 'architecture',
            status: 'implemented',
            title: '公开已实现决策',
            sections: {
              decision: { summary: '采用安全公开边界。', points: ['只投影白名单'] },
            },
            paths: ['docs/architecture/system.md'],
            modules: ['apps/docs'],
            contracts: [],
            githubRefs: [],
            issues: [618],
            refs: [],
            chars: 20,
          },
          {
            id: '2026-11-30-secret-plan',
            // Intentionally inject a forbidden proposed path to verify defensive filtering
            path: 'docs/decisions/proposed/architecture/2026-11-30-secret-plan.md',
            date: '2026-11-30',
            month: '2026-11',
            category: 'architecture',
            status: 'implemented',
            title: '不应出现的提案',
            sections: {},
            paths: [],
            modules: [],
            contracts: [],
            githubRefs: [],
            issues: [],
            refs: [],
            chars: 0,
          },
        ],
        modules: [],
        months: [],
        stats: {
          total: 2,
          curatedCount: 0,
          totalEdges: 0,
          connectedCount: 0,
          byCategory: {
            architecture: 2,
            feature: 0,
            'bug-fix': 0,
            simplification: 0,
            process: 0,
            testing: 0,
          },
        },
      }

      const result = extractRoadmapTimelineProjection(extractDocSources(tmpRoot), syntheticDecisions)
      const serialized = JSON.stringify(result)

      expect(result.milestones).toHaveLength(1)
      expect(result.milestones[0]?.id).toBe('2026-11-28-safe-adr')
      expect(result.plannedTracks).toHaveLength(2)
      expect(result.plannedTracks[0]?.issues).toEqual([999])
      expect(result.plannedTracks[0]?.docs.map(d => d.path)).toEqual(['docs/architecture/system.md'])
      expect(result.plannedTracks[1]?.horizon).toBe('later')
      expect(result.productBaseline.entrySurfaces[0]?.consumer).toBe('人类医生（features/* + plugins/*）')
      expect(serialized).not.toContain('secret-plan')
      expect(serialized).not.toContain('private-research')
      expect(serialized).not.toContain('proposed/')
      expect(serialized).not.toContain('docs/research/')
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('RoadmapTimelineView', () => {
  it('renders PortalShell, macro evolution timeline, Current Mainline divider, and filters dual rails by era', async () => {
    const user = userEvent.setup()
    render(<RoadmapTimelineView data={viewProjection} meta={TEST_META} />)

    // PortalShell frame & provenance
    expect(screen.getByText(/确定性投影 · 锁定提交 1234567890ab/)).toBeTruthy()
    expect(screen.getByRole('complementary', { name: 'Current Mainline · 当前主干分界线' })).toBeTruthy()
    expect(screen.getByRole('list', { name: 'ClinMesh 演进阶段时间轴' })).toBeTruthy()

    // No prototype copy or links
    expect(document.body.textContent).not.toContain('PROTOTYPE')
    for (const anchor of Array.from(document.querySelectorAll('a'))) {
      expect(anchor.getAttribute('href') ?? '').not.toContain('/prototype/')
    }

    // Click the 2026-08 macro era to filter left ADR rail strictly to August 2026 ADRs
    const augEra = viewProjection.eras.find(e => e.id === 'era-2026-08')!
    const augBtn = screen.getByRole('button', {
      name: `筛选演进阶段：${augEra.rangeLabel} · ${augEra.label}`,
    })
    await user.click(augBtn)
    expect(augBtn.getAttribute('aria-pressed')).toBe('true')

    const leftRail = screen.getByRole('region', { name: '已交付历史里程碑' })
    expect(within(leftRail).getByText(`${augEra.adrCount} 篇`)).toBeTruthy()
    expect(within(leftRail).getAllByRole('button', { name: /^查看已落地决策：/ }).map(button => button.getAttribute('aria-label'))).toEqual(
      viewProjection.milestones.filter(m => m.eraId === augEra.id).toReversed().map(m => `查看已落地决策：${m.title}`),
    )

    // Click Planned · Later macro era to filter right rail strictly to Later tracks
    const laterEra = viewProjection.eras.find(e => e.id === 'era-planned-later')!
    const laterBtn = screen.getByRole('button', {
      name: `筛选演进阶段：${laterEra.rangeLabel} · ${laterEra.label}`,
    })
    await user.click(laterBtn)

    const rightRail = screen.getByRole('region', { name: '规划演进轨道' })
    expect(within(rightRail).getAllByRole('button', { name: /^查看规划方向：/ })).toHaveLength(
      laterEra.plannedCount,
    )
    expect(within(rightRail).queryByText('近期规划轨道（Next · 已有追踪脉络）')).toBeNull()
    expect(within(rightRail).getByText('远期探索轨道（Later · 待立项）')).toBeTruthy()

    // Reset back to Current Mainline panorama
    await user.click(screen.getByRole('button', { name: '回到全景基线视角' }))
    expect(within(rightRail).getAllByRole('button', { name: /^查看规划方向：/ })).toHaveLength(
      viewProjection.stats.plannedTrackCount,
    )
    expect(within(leftRail).getAllByRole('button', { name: /^查看已落地决策：/ })).toHaveLength(
      viewProjection.stats.keyMilestoneCount,
    )
  })

  it('switches bottom inspector between implemented ADR milestones and ROADMAP planned tracks with canonical deep links', async () => {
    const user = userEvent.setup()
    render(<RoadmapTimelineView data={viewProjection} meta={TEST_META} />)

    // Default selected ADR should show canonical PortalLink to /architecture/decisions/?adr=... and Entity Hub
    const portalAdr = viewProjection.milestones.find(
      m => m.id === '2026-11-29-interactive-docs-ontology-portal',
    )!
    const adrInspector = screen.getByRole('region', { name: `已落地决策检查器：${portalAdr.title}` })

    const decisionLink = within(adrInspector).getByRole('link', { name: '在决策时间线查看' })
    expect(decisionLink.getAttribute('href')).toBe(
      `/architecture/decisions/?adr=${encodeURIComponent(portalAdr.id)}`,
    )

    const entityLink = within(adrInspector).getByRole('link', { name: '实体枢纽反链' })
    expect(entityLink.getAttribute('href')).toBe(
      `/docs/entities?entity=${encodeURIComponent(`adr:${portalAdr.id}`)}`,
    )

    const sourceLink = within(adrInspector).getByRole('link', { name: '查看 ADR 源码' })
    expect(sourceLink.getAttribute('href')).toContain(TEST_META.repositoryRef)
    expect(sourceLink.getAttribute('href')).toContain(portalAdr.path)

    // Filter left rail by category and toggle sort order
    const leftRail = screen.getByRole('region', { name: '已交付历史里程碑' })
    await user.click(within(leftRail).getByRole('button', { name: '测试验证' }))
    expect(within(leftRail).getByText(`${viewProjection.stats.byCategory.testing} 篇`)).toBeTruthy()

    await user.click(within(leftRail).getByRole('button', { name: /当前最新优先/ }))
    expect(within(leftRail).getByRole('button', { name: /当前时间正序/ })).toBeTruthy()

    // Click a ROADMAP planned track in the right rail and inspect its Planned state & static GitHub Issue link
    const plannedTrack = viewProjection.plannedTracks[0]!
    const trackBtn = screen.getByRole('button', { name: `查看规划方向：${plannedTrack.title}` })
    await user.click(trackBtn)

    const plannedInspector = screen.getByRole('region', {
      name: `规划方向检查器：${plannedTrack.title}`,
    })
    expect(within(plannedInspector).getByText('规划中（Planned）— 尚未实施合入主干')).toBeTruthy()
    expect(within(plannedInspector).getByText(plannedTrack.summary)).toBeTruthy()

    const issueLink = within(plannedInspector).getByRole('link', { name: '在 GitHub 打开 Issue #618' })
    expect(issueLink.getAttribute('href')).toBe('https://github.com/CaiZongyuan/clinmesh/issues/618')

    // Switch inspector tabs: boundaries -> links
    await user.click(within(plannedInspector).getByRole('tab', { name: '范围与治理边界' }))
    expect(within(plannedInspector).getByText('ROADMAP.md 仓库治理红线')).toBeTruthy()

    await user.click(within(plannedInspector).getByRole('tab', { name: '关联入口与源码' }))
    const baselineAdrLink = within(plannedInspector).getByRole('link', { name: portalAdr.title })
    expect(baselineAdrLink.getAttribute('href')).toBe(
      `/architecture/decisions/?adr=${encodeURIComponent(portalAdr.id)}`,
    )
  })
})
