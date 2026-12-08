import type { ArtifactVersionSummary } from '@clinmesh/contracts/artifacts'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HistoryIcon,
  RotateCcwIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { MarkdownRenderer } from './markdown-renderer.tsx'
import {
  getArtifactDetail,
  getArtifactVersion,
  listArtifactVersions,
  restoreArtifactVersion,
} from './artifact-api.ts'
import { artifactKindMeta } from './artifact-card.tsx'
import { exportArtifactToOfflineFile } from './artifact-export.ts'
import { ArtifactSourcesPopover } from './generative-widget.tsx'
import { IsolatedWidgetFrame } from './isolated-widget-frame.tsx'

const PANEL_WIDTH_STORAGE_KEY = 'clinmesh.artifactPanel.width:v1'
const PANEL_MIN_WIDTH = 380
const PANEL_MAX_WIDTH = 860
const PANEL_DEFAULT_WIDTH = 540

function readStoredPanelWidth(): number {
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_STORAGE_KEY)
    const parsed = raw !== null ? Number(raw) : Number.NaN
    if (Number.isFinite(parsed) && parsed >= PANEL_MIN_WIDTH && parsed <= PANEL_MAX_WIDTH) {
      return Math.round(parsed)
    }
  } catch {
    // Ignore storage errors
  }
  return PANEL_DEFAULT_WIDTH
}

export function useArtifactPanelWidth(): {
  width: number
  resize: (nextWidth: number) => void
  reset: () => void
} {
  const [width, setWidth] = useState<number>(readStoredPanelWidth)

  const resize = useCallback((nextWidth: number) => {
    const clamped = Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, nextWidth)))
    setWidth(clamped)
    try {
      window.localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(clamped))
    } catch {
      // Ignore storage errors
    }
  }, [])

  const reset = useCallback(() => {
    setWidth(PANEL_DEFAULT_WIDTH)
    try {
      window.localStorage.removeItem(PANEL_WIDTH_STORAGE_KEY)
    } catch {
      // Ignore storage errors
    }
  }, [])

  return { width, resize, reset }
}

/** Accessible drag-resize separator inspired by open-artifact PanelEdge. */
function ArtifactPanelEdge({
  width,
  onResize,
  onReset,
  zh,
}: {
  width: number
  onResize: (width: number) => void
  onReset: () => void
  zh: boolean
}): React.JSX.Element {
  const dragStartRef = useRef<{ x: number; width: number } | null>(null)

  return (
    <div
      aria-label={zh ? '拖拽调整产物面板宽度（双击重置）' : 'Resize artifact panel (double-click to reset)'}
      aria-orientation="vertical"
      aria-valuemax={PANEL_MAX_WIDTH}
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuenow={width}
      className="group relative z-10 w-2 shrink-0 cursor-col-resize select-none outline-none"
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const step = event.shiftKey ? 32 : 12
        const delta = event.key === 'ArrowLeft' ? step : -step
        onResize(width + delta)
      }}
      onPointerCancel={() => {
        dragStartRef.current = null
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        dragStartRef.current = { x: event.clientX, width }
      }}
      onPointerMove={(event) => {
        if (!dragStartRef.current) return
        const deltaX = dragStartRef.current.x - event.clientX
        onResize(dragStartRef.current.width + deltaX)
      }}
      onPointerUp={() => {
        dragStartRef.current = null
      }}
      role="separator"
      tabIndex={0}
    >
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:w-0.5 group-hover:bg-primary group-focus-visible:w-0.5 group-focus-visible:bg-primary" />
    </div>
  )
}

function dayGroupLabel(iso: string, zh: boolean): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return zh ? '历史记录' : 'History'
  const today = new Date()
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((dayStart(today) - dayStart(date)) / 86_400_000)
  if (diffDays === 0) return zh ? '今天' : 'Today'
  if (diffDays === 1) return zh ? '昨天' : 'Yesterday'
  return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
  }).format(date)
}

function formatClock(iso: string, zh: boolean): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

export interface ArtifactPanelProps {
  artifactId: string
  initialVersionId?: string | null
  layout: 'split' | 'overlay'
  zh: boolean
  onClose: () => void
  onVersionSelected?: (target: { artifactId: string; versionId: string; title: string }) => void
  onOpenInFullChat?: (target: { artifactId: string; versionId: string; title: string }) => void
}

export function ArtifactPanel({
  artifactId,
  initialVersionId = null,
  layout,
  zh,
  onClose,
  onVersionSelected,
  onOpenInFullChat,
}: ArtifactPanelProps): React.JSX.Element {
  const queryClient = useQueryClient()
  const { width, resize, reset } = useArtifactPanelWidth()
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [previewVersionId, setPreviewVersionId] = useState<string | null>(initialVersionId)
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const capabilitiesQuery = useRuntimeCapabilities()
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')

  useEffect(() => {
    setPreviewVersionId(initialVersionId)
    setRuntimeError(null)
  }, [artifactId, initialVersionId])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const detailQuery = useQuery({
    queryKey: ['artifact-detail', artifactId],
    queryFn: ({ signal }) => getArtifactDetail(artifactId, signal),
  })

  const versionsQuery = useInfiniteQuery({
    queryKey: ['artifact-versions', artifactId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => listArtifactVersions(artifactId, {
      ...(pageParam === undefined ? {} : { cursor: pageParam }),
      signal,
    }),
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
    enabled: historyOpen || detailQuery.isSuccess,
  })

  const isViewingLatest =
    previewVersionId === null
    || detailQuery.data?.artifact.currentVersionId === previewVersionId

  const specificVersionQuery = useQuery({
    queryKey: ['artifact-version', artifactId, previewVersionId],
    queryFn: ({ signal }) => getArtifactVersion(artifactId, previewVersionId!, signal),
    enabled: !isViewingLatest && previewVersionId !== null,
  })

  const restoreMutation = useMutation({
    mutationFn: (targetVersionId: string) => {
      const expectedVersionId = detailQuery.data?.artifact.currentVersionId
      if (!expectedVersionId) {
        throw new Error('Missing currentVersionId')
      }
      return restoreArtifactVersion(artifactId, targetVersionId, { expectedVersionId })
    },
    onSuccess: (mutation) => {
      setPreviewVersionId(null)
      setRuntimeError(null)
      queryClient.setQueryData(['artifact-detail', artifactId], {
        artifact: mutation.artifact,
        latestVersion: mutation.version,
      })
      void queryClient.invalidateQueries({ queryKey: ['artifact-versions', artifactId] })
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
      onVersionSelected?.({
        artifactId: mutation.artifact.artifactId,
        versionId: mutation.version.versionId,
        title: mutation.artifact.title,
      })
    },
  })

  const artifact = detailQuery.data?.artifact ?? null
  const activeVersion = isViewingLatest
    ? detailQuery.data?.latestVersion ?? null
    : specificVersionQuery.data?.version ?? detailQuery.data?.latestVersion ?? null

  const versions = useMemo(
    () => versionsQuery.data?.pages.flatMap(page => page.versions) ?? [],
    [versionsQuery.data],
  )
  const totalVersions = versionsQuery.data?.pages[0]?.total ?? versions.length
  const revisionById = useMemo(
    () => new Map(versions.map(v => [v.versionId, v.revision])),
    [versions],
  )
  const groupedVersions = useMemo(() => {
    const groups: Array<{ label: string; items: ArtifactVersionSummary[] }> = []
    for (const item of versions) {
      const label = dayGroupLabel(item.createdAt, zh)
      const existing = groups.find(g => g.label === label)
      if (existing) existing.items.push(item)
      else groups.push({ label, items: [item] })
    }
    return groups
  }, [versions, zh])

  const kindInfo = artifact ? artifactKindMeta(artifact.kind, zh) : null
  const KindIcon = kindInfo?.Icon

  const handleCopySource = async () => {
    if (!activeVersion) return
    try {
      await navigator.clipboard.writeText(activeVersion.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
    } catch {
      // Clipboard unavailable
    }
  }

  const handleDownload = async () => {
    if (!artifact || !activeVersion) return
    if (!localFileExportAllowed) {
      setRuntimeError(zh ? '导出到本机文件已被部署策略关闭。' : 'Local file export is closed by deployment policy.')
      return
    }
    setExporting(true)
    try {
      await exportArtifactToOfflineFile({
        title: activeVersion.title,
        kind: artifact.kind,
        content: activeVersion.content,
        language: activeVersion.language,
        sources: activeVersion.sources,
        revision: activeVersion.revision,
        artifactId: artifact.artifactId,
      })
    } finally {
      setExporting(false)
    }
  }

  const panelBody = (
    <section
      aria-label={zh ? '临床产物工作区面板' : 'Clinical artifact workspace panel'}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      data-cm-artifact-panel={artifactId}
    >
      {/* TopBar (Claude / open-artifact h-11 compact style) */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-card px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {KindIcon ? (
            <span className="flex size-6 shrink-0 items-center justify-center rounded bg-muted text-primary">
              <KindIcon aria-hidden="true" className="size-3.5" />
            </span>
          ) : null}
          <span className="truncate text-xs font-semibold text-foreground">
            {activeVersion?.title ?? artifact?.title ?? (zh ? '加载产物…' : 'Loading artifact…')}
          </span>
          {activeVersion ? (
            <Badge
              className="h-4 shrink-0 px-1.5 font-mono text-[10px]"
              variant={isViewingLatest ? 'secondary' : 'outline'}
            >
              v{activeVersion.revision}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <ToggleGroup
            aria-label={zh ? '产物预览与源码切换' : 'Toggle preview and source'}
            onValueChange={(values) => {
              const next = (values as Array<'preview' | 'source'>)[0]
              if (next) setViewMode(next)
            }}
            size="sm"
            spacing={0}
            value={[viewMode]}
            variant="outline"
          >
            <ToggleGroupItem className="h-7 px-2 text-[11px]" value="preview">
              {zh ? '预览' : 'Preview'}
            </ToggleGroupItem>
            <ToggleGroupItem className="h-7 px-2 text-[11px]" value="source">
              {zh ? '源码' : 'Source'}
            </ToggleGroupItem>
          </ToggleGroup>

          <Button
            aria-expanded={historyOpen}
            aria-label={zh ? '版本历史' : 'Version history'}
            className="h-7 gap-1 px-2 text-[11px]"
            onClick={() => setHistoryOpen(prev => !prev)}
            size="xs"
            type="button"
            variant={historyOpen ? 'secondary' : 'ghost'}
          >
            <HistoryIcon aria-hidden="true" className="size-3.5" />
            <span className="hidden tabular-nums xl:inline">{versions.length || artifact?.currentRevision || 1}</span>
          </Button>

          <Button
            aria-label={zh ? '复制源码' : 'Copy source'}
            className="h-7 px-1.5"
            disabled={!activeVersion}
            onClick={() => { void handleCopySource() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {copied ? (
              <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
            ) : (
              <CopyIcon aria-hidden="true" className="size-3.5" />
            )}
          </Button>

          <Button
            aria-label={localFileExportAllowed
              ? (zh ? '离线导出文件' : 'Export offline file')
              : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export closed by deployment policy')}
            className="h-7 px-1.5"
            disabled={!artifact || !activeVersion || exporting || !localFileExportAllowed}
            onClick={() => { void handleDownload() }}
            size="xs"
            title={localFileExportAllowed
              ? undefined
              : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export closed by deployment policy')}
            type="button"
            variant="ghost"
          >
            <DownloadIcon aria-hidden="true" className="size-3.5" />
          </Button>

          {layout === 'overlay' && onOpenInFullChat && artifact && activeVersion ? (
            <Button
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={() => onOpenInFullChat({
                artifactId: artifact.artifactId,
                versionId: activeVersion.versionId,
                title: activeVersion.title,
              })}
              size="xs"
              type="button"
              variant="outline"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '全屏迭代' : 'Open in Chat'}</span>
            </Button>
          ) : null}

          <Button
            aria-label={zh ? '关闭产物面板' : 'Close artifact panel'}
            className="h-7 px-1.5"
            onClick={onClose}
            size="xs"
            type="button"
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </header>

      {/* Historical Version Read-Only Banner */}
      {!isViewingLatest && artifact && activeVersion ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs">
          <span className="font-medium text-foreground">
            {zh
              ? `正在只读预览历史版本 v${activeVersion.revision}（当前最新 v${artifact.currentRevision}）`
              : `Previewing historical v${activeVersion.revision} (latest is v${artifact.currentRevision})`}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              onClick={() => {
                setPreviewVersionId(null)
                onVersionSelected?.({
                  artifactId: artifact.artifactId,
                  versionId: artifact.currentVersionId,
                  title: artifact.title,
                })
              }}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? '返回最新版' : 'Back to latest'}
            </Button>
            <Button
              disabled={restoreMutation.isPending}
              onClick={() => restoreMutation.mutate(activeVersion.versionId)}
              size="xs"
              type="button"
              variant="default"
            >
              <RotateCcwIcon aria-hidden="true" className="size-3" />
              <span>
                {restoreMutation.isPending
                  ? (zh ? '恢复中…' : 'Restoring…')
                  : (zh ? `恢复为新版本 (v${artifact.currentRevision + 1})` : `Restore as v${artifact.currentRevision + 1}`)}
              </span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Main Split: Content + Optional Right Version History Drawer */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {detailQuery.isError ? (
            <div className="p-4">
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" className="size-4" />
                <AlertDescription>
                  {zh ? '无法读取该产物内容，可能无权访问或已被移除。' : 'Failed to load artifact.'}
                </AlertDescription>
              </Alert>
            </div>
          ) : !artifact || !activeVersion ? (
            <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
              {zh ? '正在加载产物内容…' : 'Loading artifact…'}
            </div>
          ) : viewMode === 'source' ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span>
                  {zh ? '只读源码视图 · 可通过对话持续迭代修改' : 'Read-only source · iterate via chat'}
                </span>
                <span className="font-mono tabular-nums">
                  {activeVersion.language ?? artifact.kind} · {formatBytes(activeVersion.contentBytes)} · #{activeVersion.contentHash.slice(0, 8)}
                </span>
              </div>
              <pre className="min-h-0 flex-1 overflow-auto bg-muted/20 p-3 font-mono text-[11px] leading-relaxed text-foreground">
                <code>{activeVersion.content}</code>
              </pre>
            </div>
          ) : artifact.kind === 'html' || artifact.kind === 'svg' ? (
            <div className="min-h-0 flex-1 overflow-y-auto bg-background">
              <IsolatedWidgetFrame
                fillHeight={artifact.kind === 'html'}
                html={activeVersion.content}
                kind={artifact.kind}
                minHeight={320}
                mode="final"
                onRuntimeError={(msg) => setRuntimeError(msg)}
                title={activeVersion.title}
              />
            </div>
          ) : artifact.kind === 'markdown' ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <MarkdownRenderer content={activeVersion.content} />
            </div>
          ) : (
            <pre className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4 font-mono text-xs leading-relaxed text-foreground">
              <code>{activeVersion.content}</code>
            </pre>
          )}

          {runtimeError ? (
            <div className="flex items-center gap-2 border-t bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
              <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate">{runtimeError}</span>
            </div>
          ) : null}

          {restoreMutation.isError ? (
            <div className="border-t bg-destructive/5 px-3 py-1.5 text-[11px] text-destructive">
              {zh ? '恢复失败：版本可能已更新，请刷新历史列表后重试。' : 'Restore failed due to version conflict.'}
            </div>
          ) : null}
        </div>

        {/* Linear Version History Drawer */}
        {historyOpen ? (
          <aside
            aria-label={zh ? '产物线性版本历史' : 'Artifact version history'}
            className="flex w-60 shrink-0 flex-col border-l bg-card"
          >
            <div className="flex h-9 shrink-0 items-center justify-between border-b px-3 text-xs font-medium text-foreground">
              <span>{zh ? '版本历史' : 'Version History'}</span>
              <Button
                aria-label={zh ? '关闭历史栏' : 'Close history'}
                className="h-6 px-1"
                onClick={() => setHistoryOpen(false)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {groupedVersions.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11px] text-muted-foreground">
                  {zh ? '暂无历史记录' : 'No versions yet'}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {groupedVersions.map(group => (
                    <div key={group.label}>
                      <div className="mb-1 px-1.5 text-[10px] font-medium text-muted-foreground">
                        {group.label}
                      </div>
                      <div className="flex flex-col gap-1">
                        {group.items.map((ver) => {
                          const isCurrent = artifact?.currentVersionId === ver.versionId
                          const isSelected = activeVersion?.versionId === ver.versionId
                          const restoredFromRev = ver.restoredFromVersionId
                            ? revisionById.get(ver.restoredFromVersionId)
                            : undefined
                          return (
                            <Button
                              className={[
                                'h-auto w-full flex-col items-stretch justify-start gap-0.5 rounded-md border px-2 py-1.5 text-left text-[11px] font-normal transition-colors',
                                isSelected
                                  ? 'border-primary bg-primary/5 hover:bg-primary/10'
                                  : 'border-transparent hover:border-border hover:bg-muted/40',
                              ].join(' ')}
                              key={ver.versionId}
                              onClick={() => {
                                setPreviewVersionId(isCurrent ? null : ver.versionId)
                                onVersionSelected?.({
                                  artifactId: ver.artifactId,
                                  versionId: ver.versionId,
                                  title: ver.title,
                                })
                              }}
                              size="sm"
                              type="button"
                              variant="ghost"
                            >
                              <span className="flex w-full items-center justify-between gap-1">
                                <span className="font-mono font-semibold text-foreground">v{ver.revision}</span>
                                <span className="text-[10px] text-muted-foreground tabular-nums">
                                  {formatClock(ver.createdAt, zh)}
                                </span>
                              </span>
                              <span className="flex w-full flex-wrap items-center gap-1">
                                {isCurrent ? (
                                  <Badge className="h-4 px-1 text-[9px]" variant="secondary">
                                    {zh ? '当前' : 'Current'}
                                  </Badge>
                                ) : null}
                                {ver.restoredFromVersionId ? (
                                  <Badge className="h-4 px-1 text-[9px]" variant="outline">
                                    {restoredFromRev !== undefined
                                      ? (zh ? `恢复自 v${restoredFromRev}` : `Restored v${restoredFromRev}`)
                                      : (zh ? '历史恢复' : 'Restored')}
                                  </Badge>
                                ) : null}
                                <span className="text-[10px] text-muted-foreground tabular-nums">
                                  {formatBytes(ver.contentBytes)}
                                </span>
                              </span>
                            </Button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  {versionsQuery.hasNextPage ? (
                    <Button
                      className="w-full text-[11px]"
                      data-testid="artifact-versions-load-more"
                      disabled={versionsQuery.isFetchingNextPage}
                      onClick={() => void versionsQuery.fetchNextPage()}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {versionsQuery.isFetchingNextPage
                        ? (zh ? '加载中…' : 'Loading…')
                        : (zh ? `加载更多版本（已显示 ${versions.length}/${totalVersions}）` : `Load more (${versions.length}/${totalVersions})`)}
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          </aside>
        ) : null}
      </div>

      {/* Clinical Provenance & Disclaimer Footer */}
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="truncate">
          {zh
            ? '临床只读分析产物 · 仅供辅助分析，非正式医嘱或病历记录'
            : 'Read-only clinical projection · for decision support only, not a formal order'}
        </span>
        {activeVersion ? (
          <ArtifactSourcesPopover sources={activeVersion.sources} zh={zh} />
        ) : null}
      </footer>
    </section>
  )

  if (layout === 'overlay') {
    return (
      <div className="absolute inset-0 z-30 flex flex-col bg-background shadow-lg">
        {panelBody}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 shrink-0" style={{ width: `${width}px` }}>
      <ArtifactPanelEdge onReset={reset} onResize={resize} width={width} zh={zh} />
      {panelBody}
    </div>
  )
}
