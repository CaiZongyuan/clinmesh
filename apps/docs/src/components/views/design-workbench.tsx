import { useCallback, useEffect, useMemo, useState } from 'react'
import { useInRouterContext, useSearchParams } from '@rspress/core/runtime'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Resizable, ResizableHandle, ResizablePanel } from '@clinmesh/ui/components/resizable'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Separator } from '@clinmesh/ui/components/separator'
import { createTimelineController } from '@clinmesh/ui/components/timeline'
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from '@clinmesh/ui/components/tree'
import { resolveOutpatientOrderPrerequisiteGate } from '@clinmesh/web/outpatient-order-gate'
import { getWorkspaceMessages } from '@clinmesh/web/workspace-i18n'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import CheckIcon from 'kubai-icons-react/line/icons/check'
import CopyIcon from 'kubai-icons-react/line/icons/copy'
import FolderIcon from 'kubai-icons-react/line/icons/folder'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import MonitorIcon from 'kubai-icons-react/line/icons/monitor'
import MoonIcon from 'kubai-icons-react/line/icons/moon'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import SmartphoneIcon from 'kubai-icons-react/line/icons/smartphone'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import SunIcon from 'kubai-icons-react/line/icons/sun'
import SunMoonIcon from 'kubai-icons-react/line/icons/sun-moon'
import TabletIcon from 'kubai-icons-react/line/icons/tablet'
import type { DesignSystemWorkbenchProjection } from '../../../scripts/extractors/extract-design-system.ts'
import { readClientQueryParam, writeClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import { SourceLink, type PortalBuildMeta } from '../source-link.tsx'
import {
  CLINICAL_SUITE_SLUG,
  makeBannerDetail,
  makeCompletionFixture,
  useCopyFeedback,
} from './design-workbench/fixtures.ts'
import { WorkbenchPropsControls } from './design-workbench/props-controls.tsx'
import { WorkbenchStagePreview } from './design-workbench/stage-renderers.tsx'
import {
  CATEGORY_ORDER,
  DEFAULT_PROPS_STATE,
  generateJsxSnippet,
  QUICK_SWITCH_PILLS,
  resolveComponentSelection,
  type CanvasBg,
  type FontScalePreset,
  type ViewportPreset,
  type WorkbenchPropsState,
} from './design-workbench/workbench-state.ts'

export interface DesignWorkbenchProps {
  readonly data: DesignSystemWorkbenchProjection
  readonly meta: PortalBuildMeta
}

interface WorkbenchInnerProps extends DesignWorkbenchProps {
  readonly selectedSlug: string
  readonly onSelectSlug: (slug: string) => void
}

function DesignWorkbenchInner({
  data,
  meta,
  selectedSlug,
  onSelectSlug,
}: WorkbenchInnerProps): React.JSX.Element {
  const [treeQuery, setTreeQuery] = useState('')
  const [canvasBg, setCanvasBg] = useState<CanvasBg>('light')
  const [viewport, setViewport] = useState<ViewportPreset>('full')
  const [fontScale, setFontScale] = useState<FontScalePreset>('standard')
  const [propsState, setPropsState] = useState<WorkbenchPropsState>(DEFAULT_PROPS_STATE)
  const [eventLog, setEventLog] = useState<string[]>([
    '工作台就绪：可切换临床组合或 60+ 真实组件，实时调整右侧 Props 并观察 JSX 变化',
  ])
  const [alertDialogOpen, setAlertDialogOpen] = useState(false)
  const [timelineController] = useState(() => createTimelineController())
  const { copiedKey, copy } = useCopyFeedback()

  const messages = getWorkspaceMessages('zh-CN')

  const pushLog = useCallback((message: string) => {
    setEventLog(prev => [message, ...prev].slice(0, 8))
  }, [])

  const updateProp = useCallback(<K extends keyof WorkbenchPropsState>(
    key: K,
    value: WorkbenchPropsState[K],
  ) => {
    setPropsState(prev => ({ ...prev, [key]: value }))
  }, [])

  const selectedEntry = useMemo(
    () => (selectedSlug === CLINICAL_SUITE_SLUG
      ? null
      : data.components.find(item => item.slug === selectedSlug) ?? null),
    [data.components, selectedSlug],
  )

  const selectComponent = useCallback((slug: string, label?: string) => {
    onSelectSlug(slug)
    const display = label ?? (
      slug === CLINICAL_SUITE_SLUG
        ? '门诊临床组合（3 项联动）'
        : data.components.find(item => item.slug === slug)?.displayName ?? slug
    )
    pushLog(`切换检视组件 → ${display}`)
  }, [data.components, onSelectSlug, pushLog])

  const groupedTree = useMemo(() => {
    const query = treeQuery.trim().toLowerCase()
    return CATEGORY_ORDER.map(cat => ({
      ...cat,
      items: data.components
        .filter(item => item.category === cat.id)
        .filter(item =>
          query === ''
          || item.slug.toLowerCase().includes(query)
          || item.displayName.toLowerCase().includes(query)
          || item.summary.toLowerCase().includes(query)
          || item.exports.some(sym => sym.toLowerCase().includes(query)),
        ),
    })).filter(group => group.items.length > 0)
  }, [data.components, treeQuery])

  const jsxCode = useMemo(
    () => generateJsxSnippet(selectedSlug, selectedEntry, propsState),
    [propsState, selectedEntry, selectedSlug],
  )

  const bannerDetail = useMemo(
    () => makeBannerDetail(propsState.gatePreset),
    [propsState.gatePreset],
  )

  const resolvedGate = useMemo(
    () => resolveOutpatientOrderPrerequisiteGate(bannerDetail, section => {
      pushLog(`OutpatientOrderGateGuidance 回调 → 导航至医生工作台页签「${section}」`)
    }),
    [bannerDetail, pushLog],
  )

  const completionFixture = useMemo(
    () => makeCompletionFixture(propsState.completionPreset),
    [propsState.completionPreset],
  )

  const handleToggleStageTheme = (): void => {
    setCanvasBg(prev => (prev === 'dark' ? 'light' : 'dark'))
  }

  const handleReset = (): void => {
    setCanvasBg('light')
    setViewport('full')
    setFontScale('standard')
    setPropsState(DEFAULT_PROPS_STATE)
    setAlertDialogOpen(false)
    pushLog('已重置为初始合成状态')
  }

  const isPreviewDark = canvasBg === 'dark'
  const viewportWidthClass = viewport === 'mobile'
    ? 'max-w-[375px]'
    : viewport === 'tablet'
      ? 'max-w-[720px]'
      : 'max-w-full'

  const activeTitle = selectedEntry?.displayName ?? '门诊临床组合（3 项联动）'
  const activeSummary = selectedEntry?.summary ?? '同屏联动演练 PatientBanner、OutpatientOrderGateGuidance 与 EncounterCompletionChecklist（合成病例，零网络写入）'
  const activeSourcePath = selectedEntry?.sourcePath ?? 'apps/web/src/features/outpatient/completion-checklist.tsx'
  const activeSourceLabel = activeSourcePath.split('/').pop() ?? activeSourcePath
  const isInteractiveSelection = selectedEntry === null || selectedEntry.hasInteractiveStage

  return (
    <PortalShell
      actions={
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to="/ui/design"
        >
          <BookOpenIcon aria-hidden="true" className="size-3.5" />
          临床 UI 设计合同与 Token 规范
        </PortalLink>
      }
      allowExpand
      meta={meta}
      sourceLabel="docs/DESIGN.md"
      sourcePath="docs/DESIGN.md"
      viewId="ui-storybook"
    >
      {/* 顶部工作台概览与快捷操作条 */}
      <div className="space-y-2.5 rounded-xl border border-border bg-card p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="info">Storybook 三栏交互工作台</Badge>
            <Badge variant="secondary">真实源码直接复用</Badge>
            <Badge variant="outline">合成 Fixture · 零网络写入</Badge>
            <span>
              实时扫描 {data.stats.totalCount} 个工作区组件（{data.stats.uiComponentCount} 项 <code>@clinmesh/ui</code> + {data.stats.clinicalComponentCount} 项 <code>@clinmesh/web</code> 临床组件）
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              aria-label={`切换舞台主题，当前${isPreviewDark ? '暗色' : '亮色'}`}
              onClick={handleToggleStageTheme}
              size="sm"
              type="button"
              variant="outline"
            >
              <SunMoonIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              舞台主题：{isPreviewDark ? '暗色' : '亮色'}
            </Button>
            <Button
              aria-label="重置状态"
              onClick={handleReset}
              size="sm"
              type="button"
              variant="secondary"
            >
              <RotateCcwIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              重置状态
            </Button>
          </div>
        </div>

        <div aria-label="核心组件快捷切换" className="flex flex-wrap items-center gap-1.5" role="group">
          {QUICK_SWITCH_PILLS.map(pill => {
            const active = selectedSlug === pill.slug
            return (
              <Button
                aria-pressed={active}
                key={pill.slug}
                onClick={() => { selectComponent(pill.slug, pill.label) }}
                size="xs"
                type="button"
                variant={active ? 'default' : 'outline'}
              >
                {pill.slug === CLINICAL_SUITE_SLUG ? (
                  <LayersIcon aria-hidden="true" className="size-3" data-icon="inline-start" />
                ) : null}
                {pill.label}
              </Button>
            )
          })}
        </div>
      </div>

      {/* 三栏 Resizable 主工作台 */}
      <Resizable className="h-[680px] rounded-xl border border-border bg-card shadow-xs">
        {/* 左栏：组件分类目录树 */}
        <ResizablePanel className="flex flex-col bg-sidebar text-sidebar-foreground" defaultSize={23} minSize={17}>
          <div className="space-y-2 border-b border-border p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground">组件目录 Tree</span>
              <Badge variant="outline">{data.stats.totalCount}</Badge>
            </div>
            <div className="relative">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="筛选组件树"
                className="h-7 pl-7 text-xs"
                onChange={e => { setTreeQuery(e.currentTarget.value) }}
                placeholder="搜组件名或导出符号…"
                value={treeQuery}
              />
            </div>
            <Button
              aria-pressed={selectedSlug === CLINICAL_SUITE_SLUG}
              className="w-full justify-start text-xs"
              onClick={() => { selectComponent(CLINICAL_SUITE_SLUG, '门诊临床组合（3 项联动）') }}
              size="xs"
              type="button"
              variant={selectedSlug === CLINICAL_SUITE_SLUG ? 'default' : 'outline'}
            >
              <LayersIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              门诊临床组合（3 项联动）
            </Button>
          </div>

          <ScrollArea className="flex-1 p-2">
            <Tree
              aria-label="ClinMesh 组件分类树"
              defaultExpanded={CATEGORY_ORDER.map(c => c.id)}
            >
              {groupedTree.map(group => (
                <TreeItem className="flex-wrap items-center" key={group.id} value={group.id}>
                  <TreeItemIndicator />
                  <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <TreeItemLabel className="font-semibold text-foreground">
                    {group.label} ({group.items.length})
                  </TreeItemLabel>
                  <TreeGroup className="mt-1 ml-2.5 basis-full space-y-0.5 border-l border-border/70 pl-2">
                    {group.items.map(comp => {
                      const active = comp.slug === selectedSlug
                      return (
                        <TreeItem
                          aria-selected={active}
                          data-component-slug={comp.slug}
                          data-selected={active || undefined}
                          key={comp.slug}
                          onClick={event => {
                            event.stopPropagation()
                            selectComponent(comp.slug, comp.displayName)
                          }}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              event.stopPropagation()
                              selectComponent(comp.slug, comp.displayName)
                            }
                          }}
                          value={comp.slug}
                        >
                          <span
                            aria-hidden="true"
                            className={
                              comp.hasInteractiveStage
                                ? 'size-1.5 shrink-0 rounded-full bg-info'
                                : 'size-1.5 shrink-0 rounded-full bg-border'
                            }
                          />
                          <TreeItemLabel className="font-mono text-[11px]">{comp.displayName}</TreeItemLabel>
                        </TreeItem>
                      )
                    })}
                  </TreeGroup>
                </TreeItem>
              ))}
            </Tree>
          </ScrollArea>

          <div className="flex items-center gap-1.5 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
            <span className="inline-block size-2 rounded-full bg-info" />
            <span>蓝点 = 实时 Props 舞台（{data.stats.interactiveStageCount} 项）</span>
          </div>
        </ResizablePanel>

        <ResizableHandle aria-label="调整左侧目录树宽度" />

        {/* 中栏：实时预览画布 + 底部实时 JSX 与源码面板 */}
        <ResizablePanel className="flex flex-col bg-background" defaultSize={52} minSize={34}>
          {/* 画布顶栏：背景面 / 视口宽度 / 字号档位 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                aria-label="画布背景切换"
                onValueChange={v => { if (v === 'light' || v === 'dark' || v === 'card') setCanvasBg(v) }}
                value={canvasBg}
              >
                <SegmentedControlItem value="light">
                  <SunIcon aria-hidden="true" className="size-3" />
                  <span>浅色画布</span>
                </SegmentedControlItem>
                <SegmentedControlItem value="dark">
                  <MoonIcon aria-hidden="true" className="size-3" />
                  <span>深色画布</span>
                </SegmentedControlItem>
                <SegmentedControlItem value="card">
                  <span>卡片面</span>
                </SegmentedControlItem>
              </SegmentedControl>

              <SegmentedControl
                aria-label="预览视口宽度"
                onValueChange={v => { if (v === 'full' || v === 'tablet' || v === 'mobile') setViewport(v) }}
                value={viewport}
              >
                <SegmentedControlItem aria-label="全宽视口" value="full">
                  <MonitorIcon aria-hidden="true" className="size-3.5" />
                </SegmentedControlItem>
                <SegmentedControlItem aria-label="720px 工作台视口" value="tablet">
                  <TabletIcon aria-hidden="true" className="size-3.5" />
                </SegmentedControlItem>
                <SegmentedControlItem aria-label="375px 窄屏视口" value="mobile">
                  <SmartphoneIcon aria-hidden="true" className="size-3.5" />
                </SegmentedControlItem>
              </SegmentedControl>
            </div>

            <div className="flex items-center gap-1.5">
              <SegmentedControl
                aria-label="语义字号档位"
                onValueChange={v => { if (v === 'standard' || v === 'larger' || v === 'large') setFontScale(v) }}
                value={fontScale}
              >
                <SegmentedControlItem value="standard">100%</SegmentedControlItem>
                <SegmentedControlItem value="larger">112.5%</SegmentedControlItem>
                <SegmentedControlItem value="large">125%</SegmentedControlItem>
              </SegmentedControl>
              <Button
                aria-label="重置画布与 Props"
                onClick={handleReset}
                size="xs"
                title="重置画布与 Props"
                type="button"
                variant="ghost"
              >
                <RotateCcwIcon aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </div>

          {/* 实时预览舞台 */}
          <div className="flex flex-1 flex-col items-center overflow-auto p-4">
            <div
              className={`${viewportWidthClass} ${
                isPreviewDark
                  ? 'dark bg-background'
                  : canvasBg === 'card'
                    ? 'bg-card'
                    : 'bg-background'
              } clinmesh-web-root my-auto flex min-h-[220px] w-full flex-col items-center justify-center rounded-xl border border-border p-5 text-foreground transition-[max-width] duration-200`}
              data-clinmesh-app="web"
              data-font-size={fontScale === 'standard' ? undefined : fontScale}
              data-preview-theme={isPreviewDark ? 'dark' : 'light'}
              data-testid="workbench-preview-stage"
            >
              <WorkbenchStagePreview
                alertDialogOpen={alertDialogOpen}
                bannerDetail={bannerDetail}
                completionFixture={completionFixture}
                messages={messages}
                meta={meta}
                onAlertDialogOpenChange={setAlertDialogOpen}
                propsState={propsState}
                pushLog={pushLog}
                resolvedGate={resolvedGate}
                selectedEntry={selectedEntry}
                selectedSlug={selectedSlug}
                timelineController={timelineController}
                updateProp={updateProp}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
              <span>{activeTitle}</span>
              <span>·</span>
              <span>视口：{viewport === 'mobile' ? '375px' : viewport === 'tablet' ? '720px' : '100%'}</span>
              <span>·</span>
              <span>画布：{canvasBg}</span>
              <span>·</span>
              <span>字号：{fontScale === 'large' ? '125%' : fontScale === 'larger' ? '112.5%' : '100%'}</span>
            </div>
          </div>

          {/* 底部实时 JSX 与 SourceLink 抽屉 */}
          <div className="border-t border-border bg-card p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <SparklesIcon aria-hidden="true" className="size-3.5 text-info" />
                <span className="text-xs font-semibold text-foreground">实时 JSX 代码片段</span>
                <SourceLink label={activeSourceLabel} meta={meta} path={activeSourcePath} />
              </div>
              <Button
                aria-label="复制当前 JSX 代码"
                onClick={() => { copy(`jsx-${selectedSlug}`, jsxCode) }}
                size="xs"
                type="button"
                variant="outline"
              >
                {copiedKey === `jsx-${selectedSlug}` ? (
                  <CheckIcon aria-hidden="true" className="size-3 text-success" />
                ) : (
                  <CopyIcon aria-hidden="true" className="size-3" />
                )}
                <span>{copiedKey === `jsx-${selectedSlug}` ? '已复制 JSX' : '复制代码'}</span>
              </Button>
            </div>
            <pre className="max-h-36 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
              <code>{jsxCode}</code>
            </pre>
          </div>
        </ResizablePanel>

        <ResizableHandle aria-label="调整右侧属性面板宽度" />

        {/* 右栏：实时 Props 控制面板 + 回调事件日志 */}
        <ResizablePanel className="flex flex-col bg-card" defaultSize={25} minSize={18}>
          <div className="border-b border-border px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">Props &amp; 状态控制</span>
              <Badge variant={isInteractiveSelection ? 'info' : 'outline'}>
                {isInteractiveSelection ? '实时交互' : '契约检视'}
              </Badge>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={activeSummary}>
              {activeSummary}
            </p>
          </div>

          <ScrollArea className="flex-1 p-3">
            <WorkbenchPropsControls
              propsState={propsState}
              selectedEntry={selectedEntry}
              selectedSlug={selectedSlug}
              updateProp={updateProp}
            />
          </ScrollArea>

          <Separator />

          {/* 底部回调事件回显 */}
          <div className="flex h-40 flex-col bg-muted/25 p-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-semibold text-foreground">回调事件流 (Actions)</span>
              <Button
                aria-label="清空回调事件流"
                onClick={() => { setEventLog([]) }}
                size="xs"
                type="button"
                variant="ghost"
              >
                清空
              </Button>
            </div>
            <div
              aria-live="polite"
              className="flex-1 space-y-1 overflow-y-auto font-mono text-[10px] text-muted-foreground"
            >
              {eventLog.length === 0 ? (
                <p className="italic opacity-70">点击画布中的控件观察回调输出…</p>
              ) : (
                eventLog.map((line, index) => (
                  <div className="rounded bg-card px-2 py-1 text-foreground ring-1 ring-border/70" key={`${index}-${line}`}>
                    {line}
                  </div>
                ))
              )}
            </div>
          </div>
        </ResizablePanel>
      </Resizable>
    </PortalShell>
  )
}

function DesignWorkbenchWithRouter({ data, meta }: DesignWorkbenchProps): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedSlug = resolveComponentSelection(data.components, searchParams.get('component'))

  const handleSelectSlug = useCallback((slug: string) => {
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev)
        if (slug === CLINICAL_SUITE_SLUG) {
          next.delete('component')
        } else {
          next.set('component', slug)
        }
        return next
      },
      { replace: true },
    )
  }, [setSearchParams])

  return (
    <DesignWorkbenchInner
      data={data}
      meta={meta}
      onSelectSlug={handleSelectSlug}
      selectedSlug={selectedSlug}
    />
  )
}

function DesignWorkbenchStandalone({ data, meta }: DesignWorkbenchProps): React.JSX.Element {
  const [selectedSlug, setSelectedSlug] = useState<string>(CLINICAL_SUITE_SLUG)

  useEffect(() => {
    const param = readClientQueryParam('component')
    if (param !== null) {
      setSelectedSlug(resolveComponentSelection(data.components, param))
    }
  }, [data.components])

  const handleSelectSlug = useCallback((slug: string) => {
    setSelectedSlug(slug)
    writeClientQueryParam('component', slug === CLINICAL_SUITE_SLUG ? null : slug)
  }, [])

  return (
    <DesignWorkbenchInner
      data={data}
      meta={meta}
      onSelectSlug={handleSelectSlug}
      selectedSlug={selectedSlug}
    />
  )
}

export function DesignWorkbench({ data, meta }: DesignWorkbenchProps): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return <DesignWorkbenchWithRouter data={data} meta={meta} />
  }
  return <DesignWorkbenchStandalone data={data} meta={meta} />
}
