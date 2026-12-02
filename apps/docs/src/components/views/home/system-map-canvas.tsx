import { useMemo } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import ArrowDownIcon from 'kubai-icons-react/line/icons/arrow-down'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import BlocksIcon from 'kubai-icons-react/line/icons/blocks'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import BotIcon from 'kubai-icons-react/line/icons/bot'
import CpuIcon from 'kubai-icons-react/line/icons/cpu'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import FileCode2Icon from 'kubai-icons-react/line/icons/file-code'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import MonitorIcon from 'kubai-icons-react/line/icons/monitor'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import type {
  HomeFlowStep,
  HomeSystemBlock,
  SystemMapHomeProjection,
} from '../../../../scripts/extractors/extract-home.ts'
import { PORTAL_ROUTES } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { getRiskBadgeMeta } from './portal-directory-drawer.tsx'

export type SystemMapMode = 'layers' | 'outpatient'

const BLOCK_ICONS: Readonly<Record<string, typeof MonitorIcon>> = {
  'apps/web': MonitorIcon,
  'apps/cli': TerminalIcon,
  'apps/docs': BookOpenIcon,
  'packages/contracts': FileCode2Icon,
  'packages/core': CpuIcon,
  'packages/ui': LayersIcon,
  'packages/ontology': NetworkIcon,
  'apps/server': BlocksIcon,
  'store/operational-sqlite': DatabaseIcon,
  'store/reference-guideline-sqlite': DatabaseIcon,
  'docs/ontology/outpatient': GitBranchIcon,
  'planned/stateless-mcp': BotIcon,
  'planned/hospital-wide-ontology': SparklesIcon,
}

function LayerConnector({
  label,
  highlighted,
}: {
  readonly label: string
  readonly highlighted: boolean
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-center gap-3 py-1">
      <div className={`h-px flex-1 transition-colors ${highlighted ? 'bg-info/60' : 'bg-border/70'}`} />
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
          highlighted
            ? 'border-info/50 bg-info/10 font-medium text-info'
            : 'border-border bg-muted/50 text-muted-foreground'
        }`}
      >
        <ArrowDownIcon aria-hidden="true" className="size-3" />
        {label}
      </span>
      <div className={`h-px flex-1 transition-colors ${highlighted ? 'bg-info/60' : 'bg-border/70'}`} />
    </div>
  )
}

export interface SystemMapCanvasProps {
  readonly data: SystemMapHomeProjection
  readonly mapMode: SystemMapMode
  readonly showPlanned: boolean
  readonly selectedBlockId: string
  readonly effectiveModuleId: string
  readonly connectedIds: ReadonlySet<string>
  readonly selectedLane: string
  readonly selectedStepId: string | null
  readonly onMapModeChange: (mode: SystemMapMode) => void
  readonly onTogglePlanned: () => void
  readonly onSelectBlock: (blockId: string) => void
  readonly onSelectLane: (roleCode: string) => void
  readonly onSelectStep: (stepId: string, roleCode?: string) => void
}

export function SystemMapCanvas({
  data,
  mapMode,
  showPlanned,
  selectedBlockId,
  effectiveModuleId,
  connectedIds,
  selectedLane,
  selectedStepId,
  onMapModeChange,
  onTogglePlanned,
  onSelectBlock,
  onSelectLane,
  onSelectStep,
}: SystemMapCanvasProps): React.JSX.Element {
  const clientBlocks = useMemo(
    () => data.blocks.filter(block => block.layer === 'client'),
    [data.blocks],
  )
  const sharedBlocks = useMemo(
    () => data.blocks.filter(block => block.layer === 'shared'),
    [data.blocks],
  )
  const dataBlocks = useMemo(
    () => data.blocks.filter(block => block.layer === 'data'),
    [data.blocks],
  )
  const plannedBlocks = useMemo(
    () => data.blocks.filter(block => block.layer === 'planned'),
    [data.blocks],
  )

  const stepById = useMemo(
    () => new Map<string, HomeFlowStep>(data.workflow.steps.map(step => [step.id, step])),
    [data.workflow.steps],
  )

  const gatewayAndAutoSteps = useMemo(
    () =>
      data.workflow.steps.filter(
        step => step.activityType === 'XOR_GATEWAY' || step.activityType === 'SCENARIO_CALL',
      ),
    [data.workflow.steps],
  )

  const renderBlockCard = (block: HomeSystemBlock): React.JSX.Element => {
    const Icon = BLOCK_ICONS[block.id] ?? BlocksIcon
    const isSelected = selectedBlockId === block.id
    const isRelated = !isSelected && connectedIds.has(block.id)
    const isPlanned = block.status === 'planned'

    return (
      <button
        aria-pressed={isSelected}
        className={`group relative flex w-full cursor-pointer flex-col justify-between rounded-xl border p-3 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          isSelected
            ? 'border-info bg-info/10 shadow-sm ring-1 ring-info/40'
            : isRelated
              ? 'border-info/45 bg-card hover:border-info'
              : isPlanned
                ? 'border-dashed border-warning/60 bg-warning/5 hover:border-warning'
                : 'border-border bg-card hover:border-info/50 hover:bg-muted/30'
        }`}
        data-map-block={block.id}
        key={block.id}
        onClick={() => { onSelectBlock(block.id) }}
        type="button"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`inline-flex size-7 shrink-0 items-center justify-center rounded-lg ${
                isSelected
                  ? 'bg-info text-info-foreground'
                  : isPlanned
                    ? 'bg-warning/15 text-warning'
                    : 'bg-muted text-foreground group-hover:bg-accent group-hover:text-accent-foreground'
              }`}
            >
              <Icon aria-hidden="true" className="size-3.5" />
            </span>
            <span className="font-mono text-xs font-semibold text-foreground">{block.name}</span>
          </div>
          {block.operationCount !== undefined ? (
            <Badge variant="info">{block.operationCount} Ops</Badge>
          ) : isPlanned ? (
            <Badge variant="warning">Planned</Badge>
          ) : isRelated ? (
            <Badge variant="outline">关联</Badge>
          ) : null}
        </div>
        <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {block.summary}
        </p>
      </button>
    )
  }

  return (
    <>
      {/* Canvas Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="切换系统地图视角"
            onValueChange={val => {
              if (val === 'layers' || val === 'outpatient') onMapModeChange(val)
            }}
            value={mapMode}
          >
            <SegmentedControlItem value="layers">
              <LayersIcon aria-hidden="true" className="size-3.5" />
              架构分层地图（{data.metrics.workspaceCount} 包/应用）
            </SegmentedControlItem>
            <SegmentedControlItem value="outpatient">
              <GitBranchIcon aria-hidden="true" className="size-3.5" />
              门诊业务主干（{data.workflow.swimlanes.length} 泳道 · {data.workflow.steps.length} 步）
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        {mapMode === 'layers' ? (
          <Button
            aria-pressed={showPlanned}
            onClick={onTogglePlanned}
            size="xs"
            type="button"
            variant={showPlanned ? 'secondary' : 'outline'}
          >
            {showPlanned ? '已叠加 Planned 规划节点' : '+ 叠加 Planned 演进节点'}
          </Button>
        ) : (
          <span className="text-[11px] text-muted-foreground">
            点击泳道或步骤节点，右侧弹出合同与操作详情
          </span>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1 p-4">
        {mapMode === 'layers' ? (
          <div className="space-y-2.5">
            {/* Stratum 01: Client / Entry Layer */}
            <div
              aria-label="01 多入口消费层"
              className="rounded-xl border border-border/80 bg-card/60 p-3"
              role="group"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  01 · 多入口消费层（人、内置临床助手、任务 Agent 与文档门户）
                </span>
                <Badge variant="outline">Adapter 层 · 不复制状态机</Badge>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {clientBlocks.map(renderBlockCard)}
              </div>
            </div>

            <LayerConnector
              highlighted={connectedIds.has('packages/contracts') || connectedIds.has('apps/server')}
              label="HTTP / SSE / WS (/api/his/v1 · /api/agents/* · /fhir/R5) + 共享契约"
            />

            {/* Stratum 02: Shared Packages */}
            <div
              aria-label="02 共享契约与领域包"
              className="rounded-xl border border-border/80 bg-card/60 p-3"
              role="group"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  02 · 共享契约、领域纯函数、临床 UI 与业务本体包
                </span>
                <Badge variant="secondary">packages/* 单向依赖</Badge>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {sharedBlocks.map(renderBlockCard)}
              </div>
            </div>

            <LayerConnector
              highlighted={effectiveModuleId === 'apps/server'}
              label="受信 Actor Context → 共享 Query / Command Handler"
            />

            {/* Stratum 03: Single-process Modular Monolith Server + 4 Sub-Pillars */}
            <div
              aria-label="03 单进程服务端与四子内核"
              className={`rounded-xl border p-3.5 transition-colors ${
                effectiveModuleId === 'apps/server'
                  ? 'border-info bg-info/5 ring-1 ring-info/30'
                  : 'border-border bg-card/80'
              }`}
              role="group"
            >
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <button
                  aria-pressed={selectedBlockId === 'apps/server'}
                  className="flex cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-map-block="apps/server"
                  onClick={() => { onSelectBlock('apps/server') }}
                  type="button"
                >
                  <span className="inline-flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                    <BlocksIcon aria-hidden="true" className="size-3.5" />
                  </span>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-foreground">apps/server</span>
                      <Badge variant="info">单 Node.js Hono 进程 · :51868</Badge>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      点击下方 4 个核心子内核下钻内部职责与源码锚点
                    </p>
                  </div>
                </button>
                <div className="flex flex-wrap gap-1">
                  <Badge variant="outline">只读 {data.byRisk.read}</Badge>
                  <Badge variant="outline">写入 {data.byRisk.write}</Badge>
                  <Badge variant="destructive">高危写 {data.byRisk.highRiskWrite}</Badge>
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {data.serverPillars.map(pillar => {
                  const active = selectedBlockId === pillar.id
                  return (
                    <button
                      aria-pressed={active}
                      className={`cursor-pointer rounded-lg border p-2.5 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'border-info bg-info/12 shadow-xs'
                          : 'border-border/80 bg-card hover:border-info/50'
                      }`}
                      data-map-block={pillar.id}
                      key={pillar.id}
                      onClick={() => { onSelectBlock(pillar.id) }}
                      type="button"
                    >
                      <div className="text-xs font-semibold text-foreground">{pillar.name}</div>
                      <div className="mt-1">
                        <Badge variant={active ? 'info' : 'secondary'}>{pillar.tag}</Badge>
                      </div>
                      <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                        {pillar.summary}
                      </p>
                    </button>
                  )
                })}
              </div>
            </div>

            <LayerConnector
              highlighted={
                connectedIds.has('store/operational-sqlite')
                || connectedIds.has('docs/ontology/outpatient')
              }
              label="唯一权威数据源（fhir-native · domain-native · simulation-private 隔离）"
            />

            {/* Stratum 04: Authoritative Data & Ontology */}
            <div
              aria-label="04 权威存储与业务本体层"
              className="rounded-xl border border-border/80 bg-card/60 p-3"
              role="group"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  04 · 权威存储、只读参考库与门诊 11 模型本体
                </span>
                <Badge variant="outline">单写入者 SQLite + 静态本体源</Badge>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {dataBlocks.map(renderBlockCard)}
              </div>
            </div>

            {/* Optional Planned Stratum */}
            {showPlanned ? (
              <div
                aria-label="演进规划层（Planned）"
                className="rounded-xl border border-dashed border-warning/60 bg-warning/5 p-3"
                role="group"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-semibold text-warning">
                    演进规划层（Planned · 仅登记于 docs/ROADMAP.md，与当前实现严格隔离）
                  </span>
                  <PortalLink
                    className="text-[11px] font-medium text-warning underline hover:opacity-80"
                    to={PORTAL_ROUTES.roadmap}
                  >
                    查看完整路线图 →
                  </PortalLink>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {plannedBlocks.map(renderBlockCard)}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          /* Outpatient Primary Workflow Mode (6 Swimlanes + Gateways) */
          <div className="space-y-3">
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-foreground">{data.workflow.name}</div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                    一个 Encounter 贯穿挂号到复诊；医生完诊（Encounter completed）与药房发药收敛（Scenario Run completed）是两件独立的事。
                  </p>
                </div>
                <PortalLink
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-info/40 bg-info/10 px-2.5 py-1 text-xs font-medium text-info hover:bg-info/15"
                  to={PORTAL_ROUTES.workflows}
                >
                  打开完整泳道推演器
                  <ArrowRightIcon aria-hidden="true" className="size-3" />
                </PortalLink>
              </div>
            </div>

            <div className="space-y-2">
              {data.workflow.swimlanes.map((lane, laneIdx) => {
                const laneSteps = lane.stepIds
                  .map(id => stepById.get(id))
                  .filter((step): step is HomeFlowStep => step !== undefined)
                const isLaneSelected = selectedLane === lane.roleCode
                const isLaneHeaderActive = isLaneSelected && selectedStepId === null
                return (
                  <div
                    aria-label={`泳道：${lane.roleName}`}
                    className={`rounded-xl border p-3 transition-colors ${
                      isLaneSelected
                        ? 'border-info/60 bg-card shadow-xs'
                        : 'border-border bg-card/70'
                    }`}
                    key={lane.roleCode}
                    role="group"
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <button
                        aria-pressed={isLaneHeaderActive}
                        className="flex cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-map-lane={lane.roleCode}
                        onClick={() => { onSelectLane(lane.roleCode) }}
                        type="button"
                      >
                        <span className="inline-flex size-5 items-center justify-center rounded-full bg-muted font-mono text-[11px] font-semibold text-foreground">
                          {laneIdx + 1}
                        </span>
                        <span
                          className={`text-xs font-semibold ${
                            isLaneHeaderActive ? 'text-info' : 'text-foreground'
                          }`}
                        >
                          {lane.roleName}
                        </span>
                        <Badge variant="outline">{lane.roleCode}</Badge>
                      </button>
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {lane.relatedObjectIds.length} 个对象 · {lane.relatedRuleIds.length} 条门禁
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {laneSteps.map(step => {
                        const active = selectedStepId === step.id
                        const riskMeta =
                          step.risk !== undefined ? getRiskBadgeMeta(step.risk) : undefined
                        return (
                          <button
                            aria-pressed={active}
                            className={`flex max-w-full cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              active
                                ? 'border-info bg-info/12 ring-1 ring-info/40'
                                : 'border-border/80 bg-muted/30 hover:border-info/50 hover:bg-muted/60'
                            }`}
                            data-map-step={step.id}
                            key={step.id}
                            onClick={() => { onSelectStep(step.id, lane.roleCode) }}
                            type="button"
                          >
                            <span className="text-xs font-medium text-foreground">{step.name}</span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {step.operationId !== undefined ? (
                                <code className="font-mono text-[10px] text-muted-foreground">
                                  {step.operationId}
                                </code>
                              ) : (
                                <code className="font-mono text-[10px] text-muted-foreground">
                                  {step.id}
                                </code>
                              )}
                              {riskMeta !== undefined ? (
                                <Badge variant={riskMeta.variant}>{riskMeta.label}</Badge>
                              ) : step.activityType === 'SCENARIO_CALL' ? (
                                <Badge variant="secondary">Outbox 自动联动</Badge>
                              ) : null}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Gateways & Automations Strip */}
            <div
              aria-label="主链路关键门禁与分流节点"
              className="rounded-xl border border-warning/40 bg-warning/5 p-3"
              role="group"
            >
              <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-warning">
                <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
                主链路关键门禁与分流节点（点击检查）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {gatewayAndAutoSteps.map(step => {
                  const active = selectedStepId === step.id
                  return (
                    <button
                      aria-pressed={active}
                      className={`cursor-pointer rounded-md border px-2 py-1 text-left text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'border-info bg-info/15 font-medium text-info'
                          : 'border-border bg-card text-foreground hover:border-info/60'
                      }`}
                      data-map-step={step.id}
                      key={step.id}
                      onClick={() => { onSelectStep(step.id, step.roleCode) }}
                      type="button"
                    >
                      {step.activityType === 'XOR_GATEWAY' ? '◇ ' : '⚡ '}
                      {step.name}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </ScrollArea>
    </>
  )
}
