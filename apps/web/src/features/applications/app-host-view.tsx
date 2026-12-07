import type { ClinicalPlaybookSummary } from '@clinmesh/contracts/applications'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@clinmesh/ui/components/sheet'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActivityIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  Code2Icon,
  DownloadIcon,
  GitForkIcon,
  LayersIcon,
  PackageIcon,
  PencilIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import {
  downloadAppPackageFile,
  downloadNativeSourceBundle,
  exportAppOfflineSnapshotHtml,
} from './app-offline-export.ts'
import {
  exportClinicalAppNativeSource,
  exportClinicalAppPackage,
  forkClinicalApp,
  getClinicalAppDetail,
  recordClinicalAppTelemetry,
  runBatchAnalyticalQueries,
} from './applications-api.ts'
import { HostNativeAppBlock } from './host-native-blocks.tsx'

export interface AppHostViewProps {
  readonly appId: string
  readonly session: SessionContext
  readonly locale: 'zh-CN' | 'en-US'
  readonly playbooks: readonly ClinicalPlaybookSummary[]
  readonly onBackToGallery: () => void
  readonly onOpenStudio: (appId: string) => void
  readonly onOpenApp: (appId: string) => void
  readonly onNavigateWorkspace: (path: string) => void
  readonly onOpenAssistantWithPrompt: (prompt: string) => void
}

export function AppHostView({
  appId,
  session,
  locale,
  playbooks,
  onBackToGallery,
  onOpenStudio,
  onOpenApp,
  onNavigateWorkspace,
  onOpenAssistantWithPrompt,
}: AppHostViewProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const pendingAppsTarget = useSpaceNavigationStore(s => s.pendingAppsTarget)
  const consumePendingAppsTarget = useSpaceNavigationStore(s => s.consumePendingAppsTarget)
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)
  const [activePageId, setActivePageId] = useState<string>('')
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [activePlaybookId, setActivePlaybookId] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  const detailQuery = useQuery({
    queryKey: ['clinical-app-detail', appId, session.actor.workspaceId, session.actor.epoch],
    queryFn: ({ signal }) => getClinicalAppDetail(appId, undefined, signal),
  })

  const detail = detailQuery.data
  const pages = detail?.manifest.pages ?? []
  const currentPage = useMemo(
    () => pages.find(p => p.id === activePageId) ?? pages[0],
    [activePageId, pages],
  )

  useEffect(() => {
    if (!pendingAppsTarget?.pageId) return
    if (pendingAppsTarget.appId && pendingAppsTarget.appId !== appId) return
    const target = consumePendingAppsTarget()
    if (target?.pageId) {
      setActivePageId(target.pageId)
    }
  }, [appId, consumePendingAppsTarget, pendingAppsTarget])

  useEffect(() => {
    reportSpaceView('apps', {
      activeTab: currentPage?.id ?? null,
      availableTabs: pages.map(p => ({ value: p.id, label: p.title, active: p.id === currentPage?.id })),
      entities: {
        appRouteMode: 'host',
        appId,
        appPageId: currentPage?.id ?? null,
      },
    })
  }, [appId, currentPage?.id, pages, reportSpaceView])

  useEffect(() => {
    if (detail) {
      void recordClinicalAppTelemetry(detail.app.appId, {
        versionNumber: detail.activeVersion.versionNumber,
        eventKind: 'view',
      }).catch(() => undefined)
    }
  }, [detail?.app.appId, detail?.activeVersion.versionNumber])

  // Determine exact queries referenced by the current page so Query Consolidation batches them into minimal DuckDB scans
  const pageQueries = useMemo(() => {
    if (!detail || !currentPage) return []
    const neededIds = new Set<string>()
    for (const block of currentPage.blocks) {
      if (block.type === 'kpi-grid' || block.type === 'chart' || block.type === 'data-table') {
        neededIds.add(block.queryId)
      }
    }
    return detail.manifest.queries.filter(q => neededIds.has(q.id))
  }, [currentPage, detail])

  const batchQuery = useQuery({
    queryKey: ['clinical-app-batch-query', appId, session.actor.workspaceId, session.actor.epoch, currentPage?.id, pageQueries],
    queryFn: ({ signal }) => runBatchAnalyticalQueries(
      { queries: pageQueries, includeProfile: true, appId },
      signal,
    ),
    enabled: pageQueries.length > 0,
  })

  const forkMutation = useMutation({
    mutationFn: () => forkClinicalApp(appId),
    onSuccess: (forked) => {
      void queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
      onOpenStudio(forked.app.appId)
    },
  })

  const handleExportPackage = async () => {
    if (!detail) return
    const pkg = await exportClinicalAppPackage(detail.app.appId, detail.activeVersion.versionNumber)
    downloadAppPackageFile(pkg)
    setStatusNotice(zh ? `已导出便携应用包 ${pkg.packId}-${pkg.version}.app-package.json（SHA-256 已签名，零患者数据）。` : `Exported ${pkg.packId}.app-package.json`)
  }

  const handleExportSource = async () => {
    if (!detail) return
    const exported = await exportClinicalAppNativeSource(detail.app.appId, detail.activeVersion.versionNumber)
    downloadNativeSourceBundle(exported)
    setStatusNotice(zh ? `已导出干净 React 19 毕业源码包（${Object.keys(exported.files).length} 个文件）。` : 'Exported native React 19 source project.')
  }

  const handleExportOfflineHtml = () => {
    if (!detail) return
    exportAppOfflineSnapshotHtml(detail, batchQuery.data?.results ?? {})
    void recordClinicalAppTelemetry(detail.app.appId, {
      versionNumber: detail.activeVersion.versionNumber,
      eventKind: 'export_offline',
    }).catch(() => undefined)
    setStatusNotice(zh ? '已导出离线单页分析快照 HTML（含零外链 CSP 与数据血缘出处）。' : 'Exported offline snapshot HTML.')
  }

  const activePlaybook = useMemo(
    () => playbooks.find(p => p.id === activePlaybookId) ?? null,
    [activePlaybookId, playbooks],
  )

  if (detailQuery.isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {zh ? '正在加载临床应用宿主…' : 'Loading Clinical Application Host…'}
      </div>
    )
  }

  if (detailQuery.isError || !detail) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <Alert variant="destructive">
          <ShieldAlertIcon aria-hidden="true" className="size-4" />
          <AlertTitle>{zh ? '无法打开临床应用' : 'Unable to open application'}</AlertTitle>
          <AlertDescription className="mt-1 text-xs">
            {detailQuery.error instanceof Error ? detailQuery.error.message : 'Unknown error'}
          </AlertDescription>
        </Alert>
        <Button className="mt-4" onClick={onBackToGallery} size="sm" type="button" variant="outline">
          <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
          <span>{zh ? '返回应用广场' : 'Back to App Gallery'}</span>
        </Button>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" data-cm-app-host={detail.app.appId}>
      {/* Top App Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button onClick={onBackToGallery} size="xs" type="button" variant="ghost">
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '应用广场' : 'Gallery'}</span>
          </Button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold text-foreground">{detail.manifest.title}</h2>
              <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
                {detail.manifest.runtimeMode === 'sandbox-tsx' ? 'React 19 TSX Sandbox' : 'Host-Native React'}
              </Badge>
              <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
                {detail.app.shareScope === 'built-in'
                  ? (zh ? '官方模板' : 'Built-in')
                  : detail.app.shareScope === 'workspace'
                    ? (zh ? '工作区共享' : 'Workspace')
                    : (zh ? '个人应用' : 'Personal')}
              </Badge>
              <span className="font-mono text-[10px] text-muted-foreground">v{detail.activeVersion.versionNumber}</span>
            </div>
            {detail.manifest.subtitle ? (
              <p className="truncate text-[11px] text-muted-foreground">{detail.manifest.subtitle}</p>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            onClick={() => { void batchQuery.refetch() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '刷新' : 'Refresh'}</span>
          </Button>
          <Button
            data-testid="app-open-inspector-btn"
            onClick={() => setInspectorOpen(true)}
            size="xs"
            type="button"
            variant="outline"
          >
            {detail.validation.ok ? (
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-success" />
            ) : (
              <ShieldAlertIcon aria-hidden="true" className="size-3.5 text-destructive" />
            )}
            <span>{zh ? '体检与观测' : 'Health & Impact'}</span>
          </Button>
          <Button
            data-testid="app-export-offline-btn"
            onClick={handleExportOfflineHtml}
            size="xs"
            type="button"
            variant="outline"
          >
            <DownloadIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '离线快照' : 'Offline HTML'}</span>
          </Button>
          <Button
            data-testid="app-export-package-btn"
            onClick={() => { void handleExportPackage() }}
            size="xs"
            type="button"
            variant="outline"
          >
            <PackageIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '导出应用包' : 'App Package'}</span>
          </Button>
          <Button
            data-testid="app-export-source-btn"
            onClick={() => { void handleExportSource() }}
            size="xs"
            type="button"
            variant="outline"
          >
            <Code2Icon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '导出源码毕业' : 'Graduate Source'}</span>
          </Button>
          {detail.canEdit ? (
            <Button
              data-testid="app-open-studio-btn"
              onClick={() => onOpenStudio(detail.app.appId)}
              size="xs"
              type="button"
            >
              <PencilIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '在 Studio 编辑' : 'Edit in Studio'}</span>
            </Button>
          ) : (
            <Button
              data-testid="app-fork-btn"
              disabled={forkMutation.isPending}
              onClick={() => forkMutation.mutate()}
              size="xs"
              type="button"
            >
              <GitForkIcon aria-hidden="true" className="size-3.5" />
              <span>{forkMutation.isPending ? (zh ? 'Fork 中…' : 'Forking…') : (zh ? 'Fork 自定义' : 'Fork & Customize')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Multi-page navigation bar + Epoch / Query Consolidation badge */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-1.5">
        <div className="flex flex-wrap items-center gap-1" role="tablist">
          {pages.map((page) => {
            const selected = page.id === currentPage?.id
            return (
              <Button
                aria-selected={selected}
                data-testid={`app-page-tab-${page.id}`}
                key={page.id}
                onClick={() => setActivePageId(page.id)}
                role="tab"
                size="xs"
                type="button"
                variant={selected ? 'secondary' : 'ghost'}
              >
                <LayersIcon aria-hidden="true" className="size-3" />
                <span>{page.title}</span>
              </Button>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-mono">Epoch: {session.actor.epoch}</span>
          {batchQuery.data ? (
            <span className="font-mono">
              {zh
                ? `查询 ${batchQuery.data.requestedQueries} -> 扫描 ${batchQuery.data.physicalScans} · 缓存命中 ${batchQuery.data.cacheHits} · ${batchQuery.data.totalDurationMs}ms`
                : `Queries ${batchQuery.data.requestedQueries} -> Scans ${batchQuery.data.physicalScans} · Cache ${batchQuery.data.cacheHits}`}
            </span>
          ) : null}
        </div>
      </div>

      {/* Main Page Content */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-6xl flex-col gap-5 pb-12">
          {statusNotice ? (
            <Alert className="border-info/40 bg-info/5">
              <CheckCircle2Icon aria-hidden="true" className="size-4 text-info" />
              <AlertDescription className="text-xs text-foreground">{statusNotice}</AlertDescription>
            </Alert>
          ) : null}

          {detail.matchedDiseasePacks.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs">
              <span className="font-medium text-foreground">{zh ? '单向联动专病包（只读，不改写规则）：' : 'Read-only matched Disease Packs:'}</span>
              {detail.matchedDiseasePacks.map(dp => (
                <Badge key={dp.id} variant="secondary">
                  {dp.titleZh} ({dp.version})
                </Badge>
              ))}
            </div>
          ) : null}

          {currentPage?.blocks.map(block => (
            <HostNativeAppBlock
              block={block}
              ctx={{
                appId: detail.app.appId,
                workspaceId: session.actor.workspaceId,
                epoch: session.actor.epoch,
                roleCode: session.actor.roleCode,
                locale,
                compiledBundleHtml: detail.compiledBundleHtml,
                capabilities: detail.manifest.capabilities,
                platformAvailability: detail.platformAvailability,
                effectiveAllowedOperations: detail.validation.effectiveAllowedOperations,
                queryResults: batchQuery.data?.results ?? {},
                queriesLoading: batchQuery.isLoading,
                onNavigateWorkspace,
                onOpenAssistant: onOpenAssistantWithPrompt,
                onReadPlaybook: id => setActivePlaybookId(id),
                onSandboxError: (msg) => {
                  void recordClinicalAppTelemetry(detail.app.appId, {
                    versionNumber: detail.activeVersion.versionNumber,
                    eventKind: 'render_error',
                    errorCode: msg.slice(0, 60),
                  }).catch(() => undefined)
                },
              }}
              key={block.id}
            />
          ))}

          {/* Persistent Clinical Disclaimer */}
          <div className="rounded-lg border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
            {detail.manifest.clinicalDisclaimer}
          </div>
        </div>
      </div>

      {/* Health, Impact Analysis & Telemetry Sheet */}
      <Sheet onOpenChange={setInspectorOpen} open={inspectorOpen}>
        <SheetContent className="w-full max-w-lg overflow-y-auto sm:max-w-lg" side="right">
          <SheetHeader>
            <SheetTitle className="text-base">{zh ? '应用质量体检、影响面与运行观测' : 'App Health, Impact & Telemetry'}</SheetTitle>
            <SheetDescription className="text-xs">
              {zh ? '零 PHI 技术观测指标 + 上游数据包/智能视图依赖影响面扫描' : 'Zero-PHI technical telemetry & upstream dependency impact scan'}
            </SheetDescription>
          </SheetHeader>
          <div className="mt-4 space-y-4 text-xs">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <ActivityIcon aria-hidden="true" className="size-4 text-primary" />
                  <span>{zh ? '运行期观测（App Telemetry）' : 'Runtime Telemetry'}</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-2.5">
                <div className="rounded-md border p-2">
                  <div className="text-muted-foreground">{zh ? '访问次数' : 'Views'}</div>
                  <div className="mt-0.5 font-mono text-base font-bold tabular-nums">{detail.telemetry.totalViews}</div>
                </div>
                <div className="rounded-md border p-2">
                  <div className="text-muted-foreground">{zh ? '查询次数 / 错误率' : 'Queries / Error Rate'}</div>
                  <div className="mt-0.5 font-mono text-base font-bold tabular-nums">
                    {detail.telemetry.totalQueries} / {(detail.telemetry.queryErrorRate * 100).toFixed(1)}%
                  </div>
                </div>
                <div className="rounded-md border p-2">
                  <div className="text-muted-foreground">{zh ? '平均查询耗时' : 'Avg Query Latency'}</div>
                  <div className="mt-0.5 font-mono text-base font-bold tabular-nums">{detail.telemetry.avgQueryDurationMs} ms</div>
                </div>
                <div className="rounded-md border p-2">
                  <div className="text-muted-foreground">{zh ? 'AI 编辑 / 回滚次数' : 'Agent Edits / Rollbacks'}</div>
                  <div className="mt-0.5 font-mono text-base font-bold tabular-nums">
                    {detail.telemetry.agentEditCount} / {detail.telemetry.rollbackCount}
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">{zh ? '静态安全与语义体检（App Validator）' : 'Static Health Check'}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <div className="flex items-center gap-2">
                  <Badge variant={detail.validation.ok ? 'secondary' : 'destructive'}>
                    {detail.validation.ok ? (zh ? '全部通过' : 'Passed') : `${detail.validation.errorCount} Errors`}
                  </Badge>
                  <span className="text-muted-foreground">{detail.validation.warningCount} {zh ? '项提示' : 'warnings'}</span>
                </div>
                {detail.validation.issues.length === 0 ? (
                  <p className="text-muted-foreground">{zh ? '未检出 Schema、安全、查询或权限问题。' : 'Zero schema, security, query, or permission issues.'}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {detail.validation.issues.map((issue, i) => (
                      <li className="rounded-md border p-2" key={i}>
                        <div className="font-medium text-foreground">[{issue.category}] {issue.code}</div>
                        <div className="mt-0.5 text-muted-foreground">{issue.message}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">{zh ? '上游依赖影响面（Impact Analysis）' : 'Upstream Impact Analysis'}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5">
                {detail.validation.impact.map((item, i) => (
                  <div className="flex items-start justify-between gap-2 rounded-md border p-2" key={i}>
                    <div>
                      <div className="font-mono font-medium text-foreground">{item.dependencyKind}: {item.dependencyId}</div>
                      <div className="mt-0.5 text-muted-foreground">{item.message}</div>
                    </div>
                    <Badge variant={item.status === 'ok' ? 'secondary' : item.status === 'broken' ? 'destructive' : 'outline'}>
                      {item.status}
                    </Badge>
                  </div>
                ))}
              </CardContent>
            </Card>

            {detail.app.forkedFromAppId ? (
              <Button
                className="w-full"
                onClick={() => {
                  setInspectorOpen(false)
                  onOpenApp(detail.app.forkedFromAppId!)
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {zh ? '查看源模板应用' : 'Open Source Template'}
              </Button>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      {/* Playbook Viewer Sheet */}
      <Sheet onOpenChange={open => { if (!open) setActivePlaybookId(null) }} open={activePlaybook !== null}>
        <SheetContent className="w-full max-w-lg overflow-y-auto sm:max-w-lg" side="right">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2 text-base">
              <BookOpenIcon aria-hidden="true" className="size-4 text-primary" />
              <span>{activePlaybook?.title}</span>
            </SheetTitle>
            <SheetDescription className="text-xs">{activePlaybook?.summary}</SheetDescription>
          </SheetHeader>
          <pre className="mt-4 rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
            {activePlaybook?.content}
          </pre>
        </SheetContent>
      </Sheet>
    </div>
  )
}
