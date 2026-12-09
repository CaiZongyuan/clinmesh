import { useCallback, useEffect, useMemo, useState } from 'react'
import { useInRouterContext, useSearchParams } from '@rspress/core/runtime'
import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
} from '@clinmesh/ontology/projection'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import GitCommitHorizontalIcon from 'kubai-icons-react/line/icons/git-commit'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import {
  PORTAL_ROUTES,
  readClientQueryParam,
  toEntityHubUrl,
  writeClientQueryParam,
} from '../../lib/portal-routes.ts'
import { ObjectExplorer } from '../object-explorer.tsx'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import { SourceLink, type PortalBuildMeta } from '../source-link.tsx'
import { CrudCoordinationMatrix } from './object-lifecycle/crud-coordination-matrix.tsx'
import {
  buildOntologyLookup,
  deriveStateMachine,
  findObjectByQuery,
  orderObjectsForQuickSwitch,
  parseViewMode,
  resolveDefaultObject,
  type ObjectViewMode,
  type SelectionTarget,
} from './object-lifecycle/model-helpers.ts'
import { ObjectSwitcherBar } from './object-lifecycle/object-switcher-bar.tsx'
import { StateMachineGraph } from './object-lifecycle/state-machine-graph.tsx'
import { TransitionInspector } from './object-lifecycle/transition-inspector.tsx'

export type { ObjectViewMode }

export interface ObjectLifecycleViewProps {
  readonly projection: ClinMeshOntologyProjection
  readonly meta: PortalBuildMeta
}

interface ObjectLifecycleViewInnerProps extends ObjectLifecycleViewProps {
  readonly viewMode: ObjectViewMode
  readonly selectedObjectId: string
  readonly onSelectObject: (idOrName: string) => void
  readonly onChangeViewMode: (next: ObjectViewMode) => void
}

function ObjectLifecycleViewInner({
  projection,
  meta,
  viewMode,
  selectedObjectId,
  onSelectObject,
  onChangeViewMode,
}: ObjectLifecycleViewInnerProps): React.JSX.Element {
  const lookup = useMemo(() => buildOntologyLookup(projection), [projection])
  const orderedObjects = useMemo(
    () => orderObjectsForQuickSwitch(projection.businessObjects),
    [projection.businessObjects],
  )
  const defaultObject = useMemo(() => resolveDefaultObject(projection), [projection])

  const selected: ClinMeshBusinessObjectProjection | undefined =
    lookup.objectById.get(selectedObjectId) ?? defaultObject

  const [historyIds, setHistoryIds] = useState<readonly string[]>(() =>
    selected !== undefined ? [selected.id] : [],
  )

  // Keep roaming trail synced whenever active object changes (including from Graph view)
  useEffect(() => {
    if (selected === undefined) return
    setHistoryIds(prev => {
      if (prev[prev.length - 1] === selected.id) return prev
      const deduped = prev.filter(item => item !== selected.id)
      return [...deduped.slice(-5), selected.id]
    })
  }, [selected])

  const history = useMemo(
    () =>
      historyIds
        .map(id => lookup.objectById.get(id))
        .filter((obj): obj is ClinMeshBusinessObjectProjection => obj !== undefined),
    [historyIds, lookup.objectById],
  )

  const handleStepObject = useCallback(
    (delta: -1 | 1) => {
      if (selected === undefined || orderedObjects.length === 0) return
      const idx = orderedObjects.findIndex(obj => obj.id === selected.id)
      if (idx === -1) return
      const next = orderedObjects[(idx + delta + orderedObjects.length) % orderedObjects.length]
      if (next !== undefined) onSelectObject(next.id)
    },
    [onSelectObject, orderedObjects, selected],
  )

  const machine = useMemo(
    () => (selected !== undefined ? deriveStateMachine(selected, lookup) : undefined),
    [lookup, selected],
  )

  const defaultTarget = useMemo<SelectionTarget>(() => {
    if (machine === undefined) return { kind: 'state', stateId: '' }
    const primaryEdge =
      machine.edges.find(e => e.origin === 'own-command' && !e.isSelfLoop)
      ?? machine.edges.find(e => e.origin === 'own-command')
      ?? machine.edges[0]
    if (primaryEdge !== undefined) {
      return { kind: 'edge', edgeId: primaryEdge.id }
    }
    return { kind: 'state', stateId: machine.nodes[0]?.id ?? '' }
  }, [machine])

  const [selectionByObject, setSelectionByObject] = useState<
    Readonly<Record<string, SelectionTarget>>
  >({})

  const selection =
    selected !== undefined ? (selectionByObject[selected.id] ?? defaultTarget) : defaultTarget

  const handleSetSelection = useCallback(
    (next: SelectionTarget) => {
      if (selected === undefined) return
      setSelectionByObject(prev => ({ ...prev, [selected.id]: next }))
    },
    [selected],
  )

  const selectedState =
    machine !== undefined && selection.kind === 'state'
      ? machine.nodes.find(n => n.id === selection.stateId)
      : undefined
  const selectedEdge =
    machine !== undefined && selection.kind === 'edge'
      ? machine.edges.find(e => e.id === selection.edgeId)
      : undefined

  return (
    <PortalShell
      actions={
        <>
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={PORTAL_ROUTES.ontologyActions}
          >
            动作演练场
          </PortalLink>
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={PORTAL_ROUTES.ontologyModels}
          >
            11 模型全景
          </PortalLink>
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={PORTAL_ROUTES.workflows}
          >
            门诊全链路
          </PortalLink>
        </>
      }
      allowExpand
      meta={meta}
      sourceLabel="outpatient ontology"
      sourcePath="docs/ontology/outpatient/manifest.json"
      viewId="ontology-objects"
    >
      {/* Top View Mode & Ontology Summary Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="info">M1 门诊核心本体</Badge>
            <Badge variant="outline">
              {projection.meta.counts.businessObjects} 业务对象
            </Badge>
            <Badge variant="outline">
              {projection.meta.counts.actions} 业务动作
            </Badge>
            <Badge variant="outline">
              {projection.meta.counts.rules} 门禁规则
            </Badge>
            <Badge variant="outline">
              {projection.meta.counts.events} 领域事件
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            支持 <code>?object=Encounter</code> 与 <code>?view=lifecycle|graph</code> 深链；可在「生命周期状态机」与「全域对象关系图」间一键切换并保持当前对象同步。
          </p>
        </div>

        <SegmentedControl
          aria-label="业务对象视图模式"
          onValueChange={value => {
            if (value === 'lifecycle' || value === 'graph') {
              onChangeViewMode(value)
            }
          }}
          value={viewMode}
        >
          <SegmentedControlItem value="lifecycle">生命周期状态机</SegmentedControlItem>
          <SegmentedControlItem value="graph">全域对象关系图</SegmentedControlItem>
        </SegmentedControl>
      </div>

      {/* Mode 2: Full Object Relationship Graph (reuses ObjectExplorer directly) */}
      {viewMode === 'graph' ? (
        <ObjectExplorer meta={meta} projection={projection} />
      ) : selected !== undefined && machine !== undefined ? (
        /* Mode 1 (Default): 4C Business Object Lifecycle State Machine */
        <div className="space-y-4">
          <ObjectSwitcherBar
            history={history}
            objects={projection.businessObjects}
            onSelect={onSelectObject}
            onStep={handleStepObject}
            selected={selected}
            trailing={
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={machine.hasExplicitMachine ? 'info' : 'outline'}>
                  主状态字段：{machine.primaryField}
                </Badge>
                <Badge variant="secondary">
                  {machine.nodes.length} 状态 · {machine.edges.length} 转换边
                </Badge>
              </div>
            }
          />

          {/* Lifecycle Header & Orthogonal Axis Banner */}
          <div className="space-y-3 rounded-xl border border-border bg-card px-4 py-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <GitCommitHorizontalIcon aria-hidden="true" className="size-4 text-info" />
                  <h2 className="text-base font-bold text-foreground">
                    {selected.alias}（{selected.name}）状态机与转换契约
                  </h2>
                  <Badge variant="outline">{selected.id}</Badge>
                  {selected.fhirResourceType !== undefined ? (
                    <Badge variant="info">FHIR R5 {selected.fhirResourceType}</Badge>
                  ) : (
                    <Badge variant="outline">领域原生状态机</Badge>
                  )}
                </div>
                {selected.description !== undefined ? (
                  <p className="text-xs leading-relaxed text-foreground/85">
                    {selected.description}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">{machine.note}</p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <PortalLink
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  to={toEntityHubUrl(`obj:${selected.id}`)}
                >
                  <NetworkIcon aria-hidden="true" className="size-3.5" />
                  实体枢纽反链
                  <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                </PortalLink>
                <Button
                  aria-label={`在全域对象关系图中查看 ${selected.name} 的属性与关联`}
                  onClick={() => { onChangeViewMode('graph') }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  查看属性与关系图 →
                </Button>
              </div>
            </div>

            {/* Orthogonal Secondary Axis (e.g. workflowStage on Encounter, billingStatus on InvestigationRequest) */}
            {machine.secondaryAxis !== undefined ? (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-info/30 bg-info/5 px-3 py-1.5 text-xs">
                <span className="font-semibold text-info">
                  正交副轴 · {machine.secondaryAxis.label} ({machine.secondaryAxis.field})：
                </span>
                {machine.secondaryAxis.values.map((val, idx) => (
                  <span className="inline-flex items-center gap-1" key={val}>
                    <code className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {val}
                    </code>
                    {idx < (machine.secondaryAxis?.values.length ?? 0) - 1 ? (
                      <span aria-hidden="true" className="text-muted-foreground">→</span>
                    ) : null}
                  </span>
                ))}
              </div>
            ) : null}

            {/* Object-level provenance anchors */}
            {selected.docRef !== undefined || selected.sourceRefs.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5 text-xs">
                <span className="text-[11px] font-medium text-muted-foreground">对象源码与合同：</span>
                {selected.docRef !== undefined ? (
                  <SourceLink
                    {...(selected.docRef.anchor !== undefined ? { anchor: selected.docRef.anchor } : {})}
                    label={selected.docRef.label ?? `合同文档: ${selected.docRef.path}`}
                    meta={meta}
                    path={selected.docRef.path}
                  />
                ) : null}
                {selected.sourceRefs.map(ref => (
                  <SourceLink
                    {...(ref.anchor !== undefined ? { anchor: ref.anchor } : {})}
                    label={ref.label ?? (ref.symbol !== undefined ? `${ref.path} (${ref.symbol})` : ref.path)}
                    key={`${ref.path}:${ref.symbol ?? ref.anchor ?? ''}`}
                    meta={meta}
                    path={ref.path}
                  />
                ))}
              </div>
            ) : null}
          </div>

          {/* Main State Machine Canvas + Deep Contract Inspector OR Graceful Coordination Matrix */}
          {!machine.hasExplicitMachine ? (
            <CrudCoordinationMatrix
              lookup={lookup}
              machine={machine}
              meta={meta}
              obj={selected}
              onSelectObject={onSelectObject}
            />
          ) : (
            <>
              <StateMachineGraph
                machine={machine}
                objectName={selected.name}
                onSelect={handleSetSelection}
                selectedEdge={selectedEdge}
                selection={selection}
              />

              <TransitionInspector
                lookup={lookup}
                machine={machine}
                meta={meta}
                obj={selected}
                onSelectObject={onSelectObject}
                onSelectTarget={handleSetSelection}
                selectedEdge={selectedEdge}
                selectedState={selectedState}
                selection={selection}
              />
            </>
          )}
        </div>
      ) : null}
    </PortalShell>
  )
}

function ObjectLifecycleViewWithRouter({
  projection,
  meta,
}: ObjectLifecycleViewProps): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams()
  const defaultObject = useMemo(() => resolveDefaultObject(projection), [projection])

  const matchedObject = findObjectByQuery(projection.businessObjects, searchParams.get('object'))
  const selectedObjectId = matchedObject?.id ?? defaultObject?.id ?? ''
  const viewMode = parseViewMode(searchParams.get('view'))

  const handleSelectObject = useCallback(
    (idOrName: string) => {
      const target = findObjectByQuery(projection.businessObjects, idOrName)
      if (target === undefined) return
      setSearchParams(
        prev => {
          const next = new URLSearchParams(prev)
          next.set('object', target.name)
          return next
        },
        { replace: true },
      )
    },
    [projection.businessObjects, setSearchParams],
  )

  const handleChangeViewMode = useCallback(
    (nextMode: ObjectViewMode) => {
      setSearchParams(
        prev => {
          const next = new URLSearchParams(prev)
          next.set('view', nextMode)
          if (next.get('object') === null && selectedObjectId !== '') {
            const current = projection.businessObjects.find(obj => obj.id === selectedObjectId)
            if (current !== undefined) next.set('object', current.name)
          }
          return next
        },
        { replace: true },
      )
    },
    [projection.businessObjects, selectedObjectId, setSearchParams],
  )

  return (
    <ObjectLifecycleViewInner
      meta={meta}
      onChangeViewMode={handleChangeViewMode}
      onSelectObject={handleSelectObject}
      projection={projection}
      selectedObjectId={selectedObjectId}
      viewMode={viewMode}
    />
  )
}

function ObjectLifecycleViewStandalone({
  projection,
  meta,
}: ObjectLifecycleViewProps): React.JSX.Element {
  const defaultObject = useMemo(() => resolveDefaultObject(projection), [projection])
  const [selectedObjectId, setSelectedObjectId] = useState<string>(defaultObject?.id ?? '')
  const [viewMode, setViewMode] = useState<ObjectViewMode>('lifecycle')

  useEffect(() => {
    const rawObject = readClientQueryParam('object')
    const matched = findObjectByQuery(projection.businessObjects, rawObject)
    if (matched !== undefined) {
      setSelectedObjectId(matched.id)
    }
    const rawView = readClientQueryParam('view')
    if (rawView !== null) {
      setViewMode(parseViewMode(rawView))
    }
  }, [projection.businessObjects])

  const handleSelectObject = useCallback(
    (idOrName: string) => {
      const target = findObjectByQuery(projection.businessObjects, idOrName)
      if (target === undefined) return
      setSelectedObjectId(target.id)
      writeClientQueryParam('object', target.name)
    },
    [projection.businessObjects],
  )

  const handleChangeViewMode = useCallback(
    (nextMode: ObjectViewMode) => {
      setViewMode(nextMode)
      writeClientQueryParam('view', nextMode)
      const current = projection.businessObjects.find(obj => obj.id === selectedObjectId)
      if (current !== undefined) {
        writeClientQueryParam('object', current.name)
      }
    },
    [projection.businessObjects, selectedObjectId],
  )

  return (
    <ObjectLifecycleViewInner
      meta={meta}
      onChangeViewMode={handleChangeViewMode}
      onSelectObject={handleSelectObject}
      projection={projection}
      selectedObjectId={selectedObjectId}
      viewMode={viewMode}
    />
  )
}

export function ObjectLifecycleView({
  projection,
  meta,
}: ObjectLifecycleViewProps): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return <ObjectLifecycleViewWithRouter meta={meta} projection={projection} />
  }
  return <ObjectLifecycleViewStandalone meta={meta} projection={projection} />
}
