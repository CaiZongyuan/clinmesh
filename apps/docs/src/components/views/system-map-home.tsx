import { useCallback, useEffect, useMemo, useState } from 'react'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@clinmesh/ui/components/hover-card'
import { Resizable, ResizableHandle, ResizablePanel } from '@clinmesh/ui/components/resizable'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import XCircleIcon from 'kubai-icons-react/line/icons/circle-x'
import type { SystemMapHomeProjection } from '../../../scripts/extractors/extract-home.ts'
import { PORTAL_ROUTES, readClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import { PortalDirectoryDrawer } from './home/portal-directory-drawer.tsx'
import { SystemMapCanvas, type SystemMapMode } from './home/system-map-canvas.tsx'
import { SystemMapInspector } from './home/system-map-inspector.tsx'

export type { SystemMapHomeProjection }

function leadSentence(text: string): string {
  const clean = text.trim()
  if (clean === '') return ''
  const idx = clean.indexOf('。')
  return idx === -1 ? clean : clean.slice(0, idx)
}

export function SystemMapHome({
  data,
  meta,
}: {
  readonly data: SystemMapHomeProjection
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [mapMode, setMapMode] = useState<SystemMapMode>('layers')
  const [showPlanned, setShowPlanned] = useState(false)
  const [selectedBlockId, setSelectedBlockId] = useState<string>('apps/server')
  const [selectedLane, setSelectedLane] = useState<string>('outpatient-doctor')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<string>('overview')

  const blockById = useMemo(
    () => new Map(data.blocks.map(block => [block.id, block])),
    [data.blocks],
  )
  const pillarById = useMemo(
    () => new Map(data.serverPillars.map(pillar => [pillar.id, pillar])),
    [data.serverPillars],
  )

  // Honor optional ?mode= / ?block= deep links strictly on client mount (SSR-safe)
  useEffect(() => {
    const modeParam = readClientQueryParam('mode')
    if (modeParam === 'outpatient' || modeParam === 'layers') {
      setMapMode(modeParam)
    }
    const blockParam = readClientQueryParam('block')
    if (blockParam === null || blockParam === '') return
    if (pillarById.has(blockParam)) {
      setMapMode('layers')
      setSelectedBlockId(blockParam)
      return
    }
    const matchedBlock = blockById.get(blockParam)
    if (matchedBlock !== undefined) {
      setMapMode('layers')
      if (matchedBlock.status === 'planned') setShowPlanned(true)
      setSelectedBlockId(matchedBlock.id)
    }
  }, [blockById, pillarById])

  const selectedPillar = pillarById.get(selectedBlockId)
  const effectiveModuleId = selectedPillar !== undefined ? selectedPillar.parentId : selectedBlockId
  const selectedBlock = blockById.get(effectiveModuleId)

  const connectedIds = useMemo(() => {
    const set = new Set<string>([effectiveModuleId])
    for (const edge of data.edges) {
      if (!showPlanned && edge.status === 'planned') continue
      if (edge.from === effectiveModuleId) set.add(edge.to)
      if (edge.to === effectiveModuleId) set.add(edge.from)
    }
    return set
  }, [data.edges, effectiveModuleId, showPlanned])

  const upstreamEdges = useMemo(
    () =>
      data.edges.filter(
        edge => edge.from === effectiveModuleId && (showPlanned || edge.status === 'implemented'),
      ),
    [data.edges, effectiveModuleId, showPlanned],
  )

  const downstreamEdges = useMemo(
    () =>
      data.edges.filter(
        edge => edge.to === effectiveModuleId && (showPlanned || edge.status === 'implemented'),
      ),
    [data.edges, effectiveModuleId, showPlanned],
  )

  const activeLane = useMemo(
    () =>
      data.workflow.swimlanes.find(lane => lane.roleCode === selectedLane)
      ?? data.workflow.swimlanes[0],
    [data.workflow.swimlanes, selectedLane],
  )

  const selectedStep = useMemo(
    () =>
      selectedStepId !== null
        ? data.workflow.steps.find(step => step.id === selectedStepId)
        : undefined,
    [data.workflow.steps, selectedStepId],
  )

  const handleSelectBlock = useCallback(
    (blockId: string) => {
      const target = blockById.get(blockId)
      if (target?.status === 'planned') setShowPlanned(true)
      setSelectedBlockId(blockId)
    },
    [blockById],
  )

  const handleTogglePlanned = useCallback(() => {
    setShowPlanned(prev => {
      const next = !prev
      if (!next) {
        setSelectedBlockId(current => {
          const currentBlock = blockById.get(current)
          return currentBlock?.status === 'planned' ? 'apps/server' : current
        })
      }
      return next
    })
  }, [blockById])

  const handleSelectLane = useCallback((roleCode: string) => {
    setSelectedLane(roleCode)
    setSelectedStepId(null)
  }, [])

  const handleSelectStep = useCallback((stepId: string, roleCode?: string) => {
    if (roleCode !== undefined) setSelectedLane(roleCode)
    setSelectedStepId(stepId)
  }, [])

  const metricCards = useMemo(
    () => [
      {
        label: '核心业务对象（M1）',
        value: data.metrics.objectCount,
        detail: `FHIR R5 ${data.fhirVersion} · ${data.fhirResourceCount} 资源`,
        to: PORTAL_ROUTES.ontology,
      },
      {
        label: '门诊业务动作（M2）',
        value: data.metrics.actionCount,
        detail: `${data.metrics.ruleCount} 条受守卫业务规则`,
        to: PORTAL_ROUTES.ontologyActions,
      },
      {
        label: '权威 Operation',
        value: data.metrics.operationCount,
        detail: `只读 ${data.byRisk.read} · 写 ${data.byRisk.write} · 高危 ${data.byRisk.highRiskWrite}`,
        to: PORTAL_ROUTES.operations,
      },
      {
        label: '领域词表词条',
        value: data.metrics.glossaryTermCount,
        detail: `${data.metrics.glossaryContextCount} 上下文统一术语`,
        to: PORTAL_ROUTES.glossary,
      },
      {
        label: '工作区模块与护栏',
        value: data.metrics.workspaceCount,
        detail: `${data.metrics.boundaryRulesPassed}/${data.metrics.boundaryRuleCount} 依赖护栏通过`,
        to: PORTAL_ROUTES.architecture,
      },
      {
        label: '公开文档与交互页',
        value: data.metrics.totalPageCount,
        detail: `${data.metrics.publicDocCount} 篇文档 + ${data.metrics.interactiveViewCount} 交互视图`,
        to: PORTAL_ROUTES.entityHub,
      },
    ],
    [data.byRisk, data.fhirResourceCount, data.fhirVersion, data.metrics],
  )

  const whatShort = leadSentence(data.product.what) || '面向 Agent 的中国公立医院仿真 HIS'
  const notWhatShort = leadSentence(data.product.notWhat) || '非生产 HIS · 非完整 FHIR 写库'

  return (
    <PortalShell
      allowExpand
      meta={meta}
      sourceLabel="docs/PRODUCT.md"
      sourcePath="docs/PRODUCT.md"
      viewId="docs-system-map"
    >
      {/* Orientation, Live Metrics & 5 Principles Progressive Disclosure */}
      <section
        aria-label="ClinMesh 系统定位与关键指标"
        className="space-y-3 rounded-xl border border-border bg-card px-4 py-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className="inline-flex items-center gap-1.5 rounded-md bg-success/12 px-2.5 py-1 font-medium text-success"
              title={data.product.what}
            >
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
              是什么：{whatShort}
            </span>
            <span
              className="inline-flex items-center gap-1.5 rounded-md bg-destructive/10 px-2.5 py-1 font-medium text-destructive"
              title={data.product.notWhat}
            >
              <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
              不是什么：{notWhatShort}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <PortalDirectoryDrawer metrics={data.metrics} navTree={data.navTree} />
            <PortalLink
              className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              to="/docs/overview"
            >
              读产品定位
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            </PortalLink>
          </div>
        </div>

        {/* Live Metrics Cards */}
        <ul
          aria-label="系统权威规模指标"
          className="grid list-none grid-cols-2 gap-2.5 border-t border-border/70 p-0 pt-3 sm:grid-cols-3 lg:grid-cols-6"
        >
          {metricCards.map(card => (
            <li key={card.label}>
              <PortalLink
                className="group flex h-full flex-col justify-between rounded-lg border border-border bg-muted/35 px-3 py-2 transition-colors hover:border-info/60 hover:bg-accent/25"
                to={card.to}
              >
                <span className="text-[11px] font-medium text-muted-foreground group-hover:text-info">
                  {card.label}
                </span>
                <span className="mt-1 text-lg font-semibold leading-none tabular-nums text-foreground">
                  {card.value}
                </span>
                <span className="mt-1 truncate text-[10px] text-muted-foreground">{card.detail}</span>
              </PortalLink>
            </li>
          ))}
        </ul>

        {/* 5 Architectural Principles with HoverCard progressive disclosure */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5 text-xs">
          <span className="font-medium text-muted-foreground">5 条核心原则（悬停看说明）：</span>
          {data.product.principles.map(principle => (
            <HoverCard delay={150} key={principle.title}>
              <HoverCardTrigger
                aria-label={`原则 ${principle.index}：${principle.title}`}
                className="cursor-pointer rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-normal text-foreground no-underline hover:border-info hover:text-info hover:no-underline"
                onClick={() => {
                  setMapMode('layers')
                  handleSelectBlock(principle.targetBlockId)
                }}
              >
                {principle.index}. {principle.title}
              </HoverCardTrigger>
              <HoverCardContent sideOffset={8}>
                <div className="space-y-1.5">
                  <div className="font-semibold text-foreground">{principle.title}</div>
                  <p className="leading-relaxed text-muted-foreground">{principle.body}</p>
                  <div className="pt-1 text-[11px] text-info">点击标签在下方地图定位对应区块 →</div>
                </div>
              </HoverCardContent>
            </HoverCard>
          ))}
        </div>
      </section>

      {/* Main Spatial System Map + Resizable Contextual Inspector */}
      <Resizable
        className="min-h-[640px] rounded-xl border border-border bg-background"
        orientation="horizontal"
      >
        <ResizablePanel
          className="flex flex-col bg-muted/20"
          defaultSize={63}
          id="home-map-canvas"
          minSize={42}
        >
          <SystemMapCanvas
            connectedIds={connectedIds}
            data={data}
            effectiveModuleId={effectiveModuleId}
            mapMode={mapMode}
            onMapModeChange={setMapMode}
            onSelectBlock={handleSelectBlock}
            onSelectLane={handleSelectLane}
            onSelectStep={handleSelectStep}
            onTogglePlanned={handleTogglePlanned}
            selectedBlockId={selectedBlockId}
            selectedLane={selectedLane}
            selectedStepId={selectedStepId}
            showPlanned={showPlanned}
          />
        </ResizablePanel>

        <ResizableHandle aria-label="调整地图与右侧详情面板宽度" />

        <ResizablePanel
          className="flex flex-col bg-card"
          defaultSize={37}
          id="home-map-inspector"
          minSize={28}
        >
          <SystemMapInspector
            activeLane={activeLane}
            data={data}
            downstreamEdges={downstreamEdges}
            effectiveModuleId={effectiveModuleId}
            inspectorTab={inspectorTab}
            mapMode={mapMode}
            meta={meta}
            onInspectorTabChange={setInspectorTab}
            onSelectBlock={handleSelectBlock}
            selectedBlock={selectedBlock}
            selectedPillar={selectedPillar}
            selectedStep={selectedStep}
            upstreamEdges={upstreamEdges}
          />
        </ResizablePanel>
      </Resizable>
    </PortalShell>
  )
}
