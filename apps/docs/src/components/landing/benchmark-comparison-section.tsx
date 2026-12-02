import ArrowRight from 'kubai-icons-react/line/icons/arrow-right'
import ShieldCheck from 'kubai-icons-react/line/icons/shield-check'
import { useId, useState } from 'react'
import type {
  LandingBenchmarkArmSummary,
  LandingBenchmarkOverview,
} from '../../../scripts/extractors/extract-landing-summary.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { handleRovingTabKeyDown } from './landing-fixtures.ts'

type TrackId = 'backend' | 'frontend'

const TRACK_IDS: readonly TrackId[] = ['backend', 'frontend']

const FALLBACK_BENCHMARKS: LandingBenchmarkOverview = {
  generatedAt: '2026-11-28T12:50:09.058Z',
  gitCommit: 'd22a7ee0',
  modelId: 'neo-sub2api/gpt-6.1-terra',
  effortsTested: ['off', 'low'],
  totalRuns: 48,
  totalPasses: 44,
  overallAvgScorePct: 95.4,
  zeroTruthLeaks: true,
  tracks: [
    {
      id: 'backend',
      title: '后端操作面赛道（B1–B6）',
      subtitle: '6 种接入方案 · 36 次独立 SQLite 实测运行',
      taskSummary: 'T1 临床简报 · T2 安全质控审计 · T3 门诊闭环写入',
      highlightSummary: 'ClinMesh Hybrid QuickJS Codemode（B6）达成 100% 通过率，首轮 Schema Token 较扁平 MCP（B1）降 63%，总 Token 较 B1 省 47%、较传统全量 CLI（B2）省 68%。',
      footnote: '覆盖 3 项临床后端任务（T1 临床简报 · T2 安全质控审计 · T3 门诊闭环写入），每方案在 off / low 两档推理强度下独立启动洁净 SQLite 与实时 LIS Outbox 实测，无重试。',
      arms: [
        { id: 'B1-flat-mcp', shortLabel: 'B1 Flat MCP', label: 'B1: Flat MCP (73 全量扁平工具)', category: 'baseline', highlight: false, runCount: 6, passCount: 6, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 15242, avgTotalTokens: 119098, avgDurationMs: 42801, caseTruthLeakedCount: 0 },
        { id: 'B2-legacy-cli', shortLabel: 'B2 Legacy CLI', label: 'B2: Legacy CLI + 全量 SKILL.md (35KB)', category: 'baseline', highlight: false, runCount: 6, passCount: 4, passRatePct: 66.7, avgScorePct: 86.7, avgTurn1InputTokens: 12799, avgTotalTokens: 196159, avgDurationMs: 60277, caseTruthLeakedCount: 0 },
        { id: 'B3-multica-cli', shortLabel: 'B3 Multica CLI', label: 'B3: Multica-Style Agent-First CLI', category: 'cli', highlight: false, runCount: 6, passCount: 6, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 5083, avgTotalTokens: 80332, avgDurationMs: 44569, caseTruthLeakedCount: 0 },
        { id: 'B4-stateless-mcp-2026', shortLabel: 'B4 MCP 2026', label: 'B4: 2026 Stateless Progressive MCP (HTTP)', category: 'mcp', highlight: false, runCount: 6, passCount: 6, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 4991, avgTotalTokens: 91495, avgDurationMs: 50370, caseTruthLeakedCount: 0 },
        { id: 'B5-hybrid-tool-search', shortLabel: 'B5 ToolSearch', label: 'B5: Hybrid 架构 (pi-durable tool_search + 宏)', category: 'hybrid', highlight: false, runCount: 6, passCount: 6, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 5112, avgTotalTokens: 74613, avgDurationMs: 40087, caseTruthLeakedCount: 0 },
        { id: 'B6-hybrid-codemode', shortLabel: 'B6 Codemode', label: 'B6: Hybrid 架构 (pi-durable QuickJS Codemode)', category: 'hybrid', highlight: true, runCount: 6, passCount: 6, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 5650, avgTotalTokens: 63108, avgDurationMs: 42418, caseTruthLeakedCount: 0 },
      ],
    },
    {
      id: 'frontend',
      title: '前端工作台协同赛道（F1–F3）',
      subtitle: '3 种交互方案 · 12 次真实 Chromium 浏览器实测',
      taskSummary: 'U1 手改保护+撤销 · U2 批量分诊+确认门禁',
      highlightSummary: 'ClinMesh 双轨 UI-SDK（F3）达成 100% 通过率与零手改覆写（Raw DOM 基线仅 50%），总 Token 省 62%、平均耗时降 41%。',
      footnote: '覆盖 2 项工作台协同任务（U1 手改保护+撤销 · U2 批量分诊+确认门禁），在真实 Playwright Chromium + React 19 工作台上校验医生未保存手改锁、级联撤销与 data-agent-confirm 硬门禁。',
      arms: [
        { id: 'F1-raw-dom-a11y', shortLabel: 'F1 Raw DOM', label: 'F1: Raw DOM / ARIA 浏览器操控基线', category: 'baseline', highlight: false, runCount: 4, passCount: 2, passRatePct: 50, avgScorePct: 65, avgTurn1InputTokens: 4626, avgTotalTokens: 74056, avgDurationMs: 30897, caseTruthLeakedCount: 0 },
        { id: 'F2-flat-ui-sdk', shortLabel: 'F2 Flat UI-SDK', label: 'F2: 未优化 Flat UI-SDK (全量快照、无手改锁)', category: 'ui-sdk', highlight: false, runCount: 4, passCount: 4, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 4626, avgTotalTokens: 31409, avgDurationMs: 19104, caseTruthLeakedCount: 0 },
        { id: 'F3-dual-track-ui-sdk', shortLabel: 'F3 Dual-Track', label: 'F3: 双轨收敛 UI-SDK Harness (手改锁+撤销+后端互补)', category: 'ui-sdk', highlight: true, runCount: 4, passCount: 4, passRatePct: 100, avgScorePct: 100, avgTurn1InputTokens: 4944, avgTotalTokens: 28026, avgDurationMs: 18369, caseTruthLeakedCount: 0 },
      ],
    },
  ],
}

function formatK(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

function formatSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

function compactArmCode(arm: LandingBenchmarkArmSummary): string {
  const match = arm.id.match(/^([BF]\d+)/)
  return match?.[1] ?? arm.shortLabel
}

function MetricBarCard({
  title,
  direction,
  arms,
  getValue,
  formatValue,
  maxOverride,
}: {
  readonly title: string
  readonly direction: string
  readonly arms: readonly LandingBenchmarkArmSummary[]
  readonly getValue: (arm: LandingBenchmarkArmSummary) => number
  readonly formatValue: (val: number) => string
  readonly maxOverride?: number
}): React.JSX.Element {
  const maxVal = maxOverride ?? Math.max(1, ...arms.map(getValue))
  return (
    <div className="cm-bench-chart-card">
      <div className="cm-bench-chart-head">
        <strong>{title}</strong>
        <span>{direction}</span>
      </div>
      <div className="cm-bench-bars" role="list" aria-label={title}>
        {arms.map((arm) => {
          const val = getValue(arm)
          const pct = Math.max(6, Math.round((val / maxVal) * 100))
          return (
            <div
              className="cm-bench-bar-col"
              data-highlight={arm.highlight}
              key={arm.id}
              role="listitem"
              title={`${arm.label}：${formatValue(val)}`}
            >
              <span className="cm-bench-bar-val">{formatValue(val)}</span>
              <div className="cm-bench-bar-track">
                <i className="cm-bench-bar-fill" style={{ height: `${pct}%` }} />
              </div>
              <span className="cm-bench-bar-label">{compactArmCode(arm)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * PenguinHarness 风格「三联柱状图 + 响应式明细数据表」实测基准对比区。
 * 数据完全来自仓库构建期确定性投影（.generated/data/landing-summary.json，源自脱敏后的 48 次真实 Harness 实测）。
 */
export function BenchmarkComparisonSection({
  benchmarks,
}: {
  readonly benchmarks?: LandingBenchmarkOverview | undefined
}): React.JSX.Element {
  const data = benchmarks ?? FALLBACK_BENCHMARKS
  const [activeTrackId, setActiveTrackId] = useState<TrackId>('backend')
  const idPrefix = useId()

  const activeTrack = data.tracks.find(t => t.id === activeTrackId) ?? data.tracks[0]!
  const captionId = `${idPrefix}-bench-caption`

  const selectTrack = (next: TrackId): void => {
    setActiveTrackId(next)
  }

  return (
    <section className="cm-section" id="benchmarks">
      <header className="cm-section-head">
        <span className="cm-eyebrow">实测 Harness 基准</span>
        <h2>渐进式操作面与双轨 UI-SDK，<br />准确率拉满且 Token 砍半</h2>
        <p>
          基于同一合成病例、独立临时 SQLite 与真实 Chromium 浏览器完成 {data.totalRuns} 次端到端实测，按确定性 SQLite 与门禁 Oracle 验收。
        </p>
      </header>

      <div className="cm-bench-meta-pills">
        <span><ShieldCheck aria-hidden="true" size={14} /> 隐藏病例真值 {data.zeroTruthLeaks ? '0 次泄露' : '已核验'}</span>
        <span>{data.totalPasses} / {data.totalRuns} 运行通过 · 平均 {data.overallAvgScorePct}%</span>
        <span>零静默重试 · <code>{data.gitCommit}</code></span>
      </div>

      <div className="cm-bench-tabs-bar">
        <div
          aria-label="选择实测基准赛道"
          className="cm-bench-tablist"
          onKeyDown={ev => { handleRovingTabKeyDown(ev, TRACK_IDS, activeTrackId, selectTrack) }}
          role="tablist"
        >
          {data.tracks.map((track) => {
            const tabId = `${idPrefix}-tab-${track.id}`
            const selected = activeTrack.id === track.id
            return (
              <button
                aria-selected={selected}
                className="cm-bench-tab"
                id={tabId}
                key={track.id}
                onClick={(ev) => {
                  selectTrack(track.id)
                  ev.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                }}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                <span>{track.title}</span>
                <small>{track.subtitle}</small>
              </button>
            )
          })}
        </div>
        <PortalLink className="cm-bench-waterfall-link" to="/agent/traces">
          查看完整评测瀑布流
          <ArrowRight aria-hidden="true" size={14} />
        </PortalLink>
      </div>

      <div
        aria-labelledby={`${idPrefix}-tab-${activeTrack.id}`}
        className="cm-bench-panel"
        role="tabpanel"
      >
        <p className="cm-bench-summary">{activeTrack.highlightSummary}</p>

        <div className="cm-bench-charts-grid">
          <MetricBarCard
            arms={activeTrack.arms}
            direction="↑ 越高越好"
            formatValue={v => `${v.toFixed(1)}%`}
            getValue={arm => arm.avgScorePct}
            maxOverride={100}
            title="Oracle 平均得分"
          />
          <MetricBarCard
            arms={activeTrack.arms}
            direction="↓ 越低越好"
            formatValue={formatK}
            getValue={arm => arm.avgTotalTokens}
            title="单次平均总 Token"
          />
          <MetricBarCard
            arms={activeTrack.arms}
            direction="↓ 越低越好"
            formatValue={activeTrack.id === 'backend' ? formatK : formatSec}
            getValue={arm => activeTrack.id === 'backend' ? arm.avgTurn1InputTokens : arm.avgDurationMs}
            title={activeTrack.id === 'backend' ? '首轮 Schema Token' : '平均端到端耗时'}
          />
        </div>

        <div
          aria-labelledby={captionId}
          className="cm-bench-table-wrap"
          role="region"
          tabIndex={0}
        >
          <table className="cm-bench-table">
            <caption className="visually-hidden" id={captionId}>
              {`${activeTrack.title} 实测指标对比表`}
            </caption>
            <thead>
              <tr>
                <th scope="col">实验方案</th>
                <th className="num" scope="col">通过率</th>
                <th className="num" scope="col">平均得分</th>
                <th className="num" scope="col">首轮 Token</th>
                <th className="num" scope="col">平均总 Token</th>
                <th className="num" scope="col">平均耗时</th>
              </tr>
            </thead>
            <tbody>
              {activeTrack.arms.map(arm => (
                <tr data-highlight={arm.highlight} key={arm.id}>
                  <th scope="row">
                    <span className="cm-bench-arm-name">
                      {arm.shortLabel}
                      {arm.highlight && <span className="cm-bench-rec-tag">收敛方案</span>}
                    </span>
                    <small>{arm.label}</small>
                  </th>
                  <td className="num" data-col="pass">{`${arm.passCount} / ${arm.runCount} (${arm.passRatePct}%)`}</td>
                  <td className="num" data-col="score"><strong>{`${arm.avgScorePct.toFixed(1)}%`}</strong></td>
                  <td className="num" data-col="turn1">{formatK(arm.avgTurn1InputTokens)}</td>
                  <td className="num" data-col="total"><strong>{formatK(arm.avgTotalTokens)}</strong></td>
                  <td className="num" data-col="dur">{formatSec(arm.avgDurationMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="cm-bench-footnote">
          {activeTrack.footnote} 脱敏明细与逐轮 Tool Call 瀑布流均可在 <PortalLink to="/agent/traces">/agent/traces</PortalLink> 复查。
        </p>
      </div>
    </section>
  )
}
