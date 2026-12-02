import { useCallback, useEffect, useMemo, useState } from 'react'
import { BrowserOnly } from '@rspress/core/runtime'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Switch } from '@clinmesh/ui/components/switch'
import ChevronLeftIcon from 'kubai-icons-react/line/icons/chevron-left'
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import type {
  BlueprintRoleFilterGroup,
  WorkflowBlueprintProjection,
} from '../../../scripts/extractors/extract-workflow.ts'
import {
  PORTAL_ROUTES,
  readClientQueryParam,
  writeClientQueryParam,
} from '../../lib/portal-routes.ts'
import { MermaidDiagram } from '../mermaid-diagram.tsx'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import { SafeSourceLink, WorkflowBoundaryBar } from './workflow/blueprint-cards.tsx'
import { BlueprintMatrixTable } from './workflow/blueprint-matrix.tsx'
import { StageSliceInspector, type InspectorTabValue } from './workflow/stage-inspector.tsx'

export type { WorkflowBlueprintProjection }

function findStageByParam(
  stages: WorkflowBlueprintProjection['stages'],
  rawParam: string | null,
): WorkflowBlueprintProjection['stages'][number] | undefined {
  if (rawParam === null || rawParam.trim() === '') return undefined
  const needle = rawParam.trim().toLowerCase()
  return stages.find(
    stage =>
      stage.id.toLowerCase() === needle
      || String(stage.index) === needle
      || `0${stage.index}` === needle,
  )
}

export function WorkflowBlueprintView({
  data,
  meta,
}: {
  readonly data: WorkflowBlueprintProjection
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const initialStageId = data.stages[0]?.id ?? 'prepare'
  const [selectedStageId, setSelectedStageId] = useState<string>(initialStageId)
  const [roleFilter, setRoleFilter] = useState<BlueprintRoleFilterGroup>('all')
  const [focusColumnOnly, setFocusColumnOnly] = useState<boolean>(false)
  const [activeTab, setActiveTab] = useState<InspectorTabValue>('stack')
  const [showMermaid, setShowMermaid] = useState<boolean>(false)

  // Hydrate ?stage= deep link after mount (SSR-safe)
  useEffect(() => {
    const matched = findStageByParam(data.stages, readClientQueryParam('stage'))
    if (matched !== undefined) {
      setSelectedStageId(matched.id)
    }
  }, [data.stages])

  const selectedStage = useMemo(
    () => data.stages.find(stage => stage.id === selectedStageId) ?? data.stages[0],
    [data.stages, selectedStageId],
  )
  const selectedIdx = selectedStage !== undefined
    ? data.stages.findIndex(stage => stage.id === selectedStage.id)
    : 0

  const stagesWithFixtures = useMemo(
    () => data.stages.filter(stage => stage.fixtures.length > 0),
    [data.stages],
  )

  const handleSelectStage = useCallback((stageId: string) => {
    setSelectedStageId(stageId)
    writeClientQueryParam('stage', stageId)
  }, [])

  const handlePrevStage = useCallback(() => {
    const prev = data.stages[selectedIdx - 1]
    if (prev !== undefined) {
      handleSelectStage(prev.id)
    }
  }, [data.stages, handleSelectStage, selectedIdx])

  const handleNextStage = useCallback(() => {
    const next = data.stages[selectedIdx + 1]
    if (next !== undefined) {
      handleSelectStage(next.id)
    }
  }, [data.stages, handleSelectStage, selectedIdx])

  const handleReset = useCallback(() => {
    setSelectedStageId(initialStageId)
    setRoleFilter('all')
    setFocusColumnOnly(false)
    setActiveTab('stack')
    writeClientQueryParam('stage', null)
  }, [initialStageId])

  const encounterPhaseIdx = selectedStage !== undefined
    ? data.encounterLifecycle.indexOf(selectedStage.encounterPhase)
    : -1

  return (
    <PortalShell
      actions={
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={PORTAL_ROUTES.ontologyActions}
        >
          动作演练场 ({data.counts.fixtures})
        </PortalLink>
      }
      allowExpand
      meta={meta}
      sourceLabel="outpatient-workflows.md"
      sourcePath="docs/architecture/outpatient-workflows.md"
      viewId="workflows-blueprint"
    >
      {/* Dual-Boundary Header Bar (Walk-in Scope + Encounter vs Scenario Run Terminals) */}
      <WorkflowBoundaryBar
        boundaries={data.boundaries}
        meta={meta}
        onSelectStage={handleSelectStage}
        selectedStageId={selectedStage?.id ?? initialStageId}
      />

      {/* Matrix Controls + Stage Stepper + Encounter / Scenario Run Lifecycle Indicator */}
      <div className="space-y-2.5 rounded-xl border border-border bg-card px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-xs font-semibold text-foreground">按岗位高亮阶段：</span>
            <SegmentedControl<BlueprintRoleFilterGroup>
              aria-label="按岗位高亮服务蓝图阶段"
              onValueChange={val => {
                if (val !== null) setRoleFilter(val)
              }}
              value={roleFilter}
            >
              <SegmentedControlItem value="all">全岗位</SegmentedControlItem>
              <SegmentedControlItem value="registrar">挂号/管理</SegmentedControlItem>
              <SegmentedControlItem value="triage-nurse">分诊</SegmentedControlItem>
              <SegmentedControlItem value="outpatient-doctor">接诊医生</SegmentedControlItem>
              <SegmentedControlItem value="cashier">收费员</SegmentedControlItem>
              <SegmentedControlItem value="pharmacist">LIS / 药师</SegmentedControlItem>
            </SegmentedControl>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Switch
                aria-label="聚焦选中垂直切面"
                checked={focusColumnOnly}
                onCheckedChange={setFocusColumnOnly}
              />
              <span>聚焦选中垂直切面</span>
            </label>

            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">
                阶段 {selectedStage?.index ?? 1} / {data.counts.stages}
              </Badge>
              <Button
                aria-label="上一阶段（上一步）"
                disabled={selectedIdx <= 0}
                onClick={handlePrevStage}
                size="xs"
                type="button"
                variant="outline"
              >
                <ChevronLeftIcon aria-hidden="true" className="size-3.5" />
                上一阶段
              </Button>
              <Button
                aria-label="下一阶段（下一步）"
                disabled={selectedIdx < 0 || selectedIdx >= data.stages.length - 1}
                onClick={handleNextStage}
                size="xs"
                type="button"
              >
                下一阶段
                <ChevronRightIcon aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                aria-label="重置阶段与筛选"
                onClick={handleReset}
                size="xs"
                type="button"
                variant="secondary"
              >
                <RotateCcwIcon aria-hidden="true" className="size-3" />
                重置
              </Button>
            </div>
          </div>
        </div>

        {/* Synchronized Encounter Lifecycle vs Scenario Run Convergence Strip */}
        {selectedStage !== undefined ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-xs">
            <div aria-label="Encounter 生命周期阶段" className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-foreground">Encounter 生命周期：</span>
              {data.encounterLifecycle.map((phase, idx) => {
                const isActive = phase === selectedStage.encounterPhase
                const isDone = encounterPhaseIdx > idx
                return (
                  <div className="inline-flex items-center gap-1" key={phase}>
                    <span
                      className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        isActive
                          ? 'border-info bg-info/15 font-semibold text-info'
                          : isDone
                            ? 'border-success/50 bg-success/10 text-success'
                            : 'border-border bg-muted/30 text-muted-foreground'
                      }`}
                    >
                      {phase}
                    </span>
                    {idx < data.encounterLifecycle.length - 1 ? (
                      <ChevronRightIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                    ) : null}
                  </div>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-muted-foreground">
                {data.counts.stages} 阶段 · {data.counts.operations} Operation · {data.counts.rules} 门禁规则 · {data.counts.fixtures} 演练 Fixture
              </span>
              <Badge variant={selectedStage.scenarioRunStatus === 'completed' ? 'success' : 'secondary'}>
                Scenario Run: {selectedStage.scenarioRunStatus}
              </Badge>
            </div>
          </div>
        ) : null}
      </div>

      {/* 8-Stage x 5-Swimlane Service Blueprint Matrix */}
      <BlueprintMatrixTable
        focusColumnOnly={focusColumnOnly}
        onSelectStage={handleSelectStage}
        roleFilter={roleFilter}
        selectedStageId={selectedStage?.id ?? initialStageId}
        stages={data.stages}
      />

      {/* Synchronized Vertical Slice Deep-Dive Inspector */}
      {selectedStage !== undefined ? (
        <StageSliceInspector
          activeTab={activeTab}
          meta={meta}
          onSelectStage={handleSelectStage}
          onTabChange={setActiveTab}
          stage={selectedStage}
          stagesWithFixtures={stagesWithFixtures}
        />
      ) : null}

      {/* Workflow Provenance Strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs">
        <span className="font-medium text-foreground">工作流权威源码与契约测试：</span>
        {data.provenance.docRef !== undefined ? (
          <SafeSourceLink
            anchor={data.provenance.docRef.anchor}
            label={data.provenance.docRef.label ?? data.provenance.docRef.path}
            meta={meta}
            path={data.provenance.docRef.path}
          />
        ) : null}
        {data.provenance.sourceRefs.map(ref => (
          <SafeSourceLink
            anchor={ref.anchor}
            key={`${ref.path}#${ref.anchor ?? ''}`}
            label={ref.label ?? ref.path}
            meta={meta}
            path={ref.path}
          />
        ))}
        {data.provenance.testRefs.map(testPath => (
          <SafeSourceLink key={testPath} label={`测试: ${testPath}`} meta={meta} path={testPath} />
        ))}
      </div>

      {/* Collapsible Static Mermaid Full-Flow Overview */}
      <details
        className="rounded-xl border border-border bg-card p-4"
        onToggle={event => { setShowMermaid(event.currentTarget.open) }}
      >
        <summary className="cursor-pointer select-none text-sm font-semibold text-foreground hover:text-info">
          展开静态流程图总览（Mermaid 全链路 · {data.counts.workflowSteps} 节点 / {data.counts.branchEdges} 条异常、门禁与恢复分支）
        </summary>
        <div className="mt-3">
          {showMermaid ? (
            <BrowserOnly
              fallback={
                <pre className="overflow-x-auto rounded bg-muted p-3 font-mono text-[11px] text-foreground">
                  {data.mermaidChart}
                </pre>
              }
            >
              {() => (
                <MermaidDiagram
                  caption="现场普通门诊全链路主干与并发冲突、开单门禁、未知支付恢复分支总览"
                  chart={data.mermaidChart}
                />
              )}
            </BrowserOnly>
          ) : (
            <pre className="overflow-x-auto rounded bg-muted p-3 font-mono text-[11px] text-foreground">
              {data.mermaidChart}
            </pre>
          )}
        </div>
      </details>
    </PortalShell>
  )
}
