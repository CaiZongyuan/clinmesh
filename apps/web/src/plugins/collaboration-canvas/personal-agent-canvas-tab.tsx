import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CircleAlertIcon,
  ExternalLinkIcon,
  LayersIcon,
  PinIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
  SquareIcon,
  Trash2Icon,
} from 'lucide-react'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { useChatHandoffStore } from '../../shell/spaces/chat-handoff.ts'
import type { PersonalAgentCanvasTabProps } from '../../shell/plugin-contracts.ts'
import {
  deleteOpenArtifact,
  formatOpenArtifactTypeLabel,
  getOpenArtifactStatus,
  OPEN_ARTIFACT_TYPE_CATALOG,
  openArtifactThumbnailUrl,
  startOpenArtifactDaemon,
  stopOpenArtifactDaemon,
  updateOpenArtifactMetadata,
} from './open-artifact-api.ts'
import { openArtifactTypeIcon } from './open-artifact-card.tsx'

function formatRelativeTime(iso: string, zh: boolean): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  if (diffSec < 3600) return zh ? `${Math.floor(diffSec / 60)} 分钟前` : `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86_400) return zh ? `${Math.floor(diffSec / 3600)} 小时前` : `${Math.floor(diffSec / 3600)}h ago`
  return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(ts))
}

export function PersonalAgentCanvasTab({
  locale,
  onNavigate,
}: PersonalAgentCanvasTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const setChatHandoff = useChatHandoffStore(s => s.setHandoff)

  const openArtifactStatusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    queryFn: ({ signal }) => getOpenArtifactStatus(signal),
    staleTime: 15_000,
    retry: false,
  })
  const capabilitiesQuery = useRuntimeCapabilities()
  const pluginWriteAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'plugin-write-business-db')
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')

  const startOpenArtifactMutation = useMutation({
    mutationFn: () => startOpenArtifactDaemon(),
    onSuccess: (data) => {
      queryClient.setQueryData(['open-artifact-status'], data)
    },
  })

  const stopOpenArtifactMutation = useMutation({
    mutationFn: () => stopOpenArtifactDaemon(),
    onSuccess: (data) => {
      queryClient.setQueryData(['open-artifact-status'], data)
    },
  })

  const pinOpenArtifactMutation = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      updateOpenArtifactMetadata(id, { pinned }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['open-artifact-status'] })
    },
  })

  const deleteOpenArtifactMutation = useMutation({
    mutationFn: (id: string) => deleteOpenArtifact(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['open-artifact-status'] })
    },
  })

  const oaStatus = openArtifactStatusQuery.data ?? null
  const oaArtifacts = oaStatus?.artifacts ?? []

  return (
    <div className="flex flex-col gap-5" data-testid="open-artifact-studio-panel">
      {/* Canvas Status & Lifecycle Bar */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-info/10 text-info">
                <LayersIcon aria-hidden="true" className="size-4" />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="text-sm">
                    {zh ? '协作画布' : 'Canvas'}
                  </CardTitle>
                  <Badge
                    variant={
                      oaStatus?.daemonState === 'connected'
                        ? 'default'
                        : oaStatus?.daemonState === 'error'
                          ? 'destructive'
                          : 'secondary'
                    }
                  >
                    {oaStatus?.daemonState === 'connected'
                      ? (zh ? '运行中' : 'Running')
                      : oaStatus?.daemonState === 'connecting'
                        ? (zh ? '启动中…' : 'Starting…')
                        : oaStatus?.daemonState === 'stopped'
                          ? (zh ? '已启用（未启动）' : 'Enabled (Stopped)')
                          : oaStatus?.daemonState === 'error'
                            ? (zh ? '服务异常' : 'Error')
                            : (zh ? '默认关闭' : 'Disabled')}
                  </Badge>
                </div>
                <CardDescription className="mt-1 text-xs">
                  {zh
                    ? '支持演示文稿 (PPTX)、电子表格 (XLSX)、协同文档 (Word/PDF)、数据看板、无限白板等 9 种可在线编辑、批注与导出的交互文件。'
                    : 'Create, edit, comment on, and export 9 interactive document types including Slides, Sheets, Docs, Dashboards, and Whiteboards.'}
                </CardDescription>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {oaStatus?.daemonState !== 'connected' ? (
                <Button
                  agentResponsibility
                  data-testid="studio-enable-start"
                  disabled={startOpenArtifactMutation.isPending || oaStatus?.runtimeAvailable === false || !pluginWriteAllowed}
                  onClick={() => startOpenArtifactMutation.mutate()}
                  size="xs"
                  title={pluginWriteAllowed
                    ? undefined
                    : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                  type="button"
                >
                  <PlayIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '启用并启动' : 'Enable & Start'}</span>
                </Button>
              ) : (
                <Button
                  agentResponsibility
                  disabled={stopOpenArtifactMutation.isPending}
                  onClick={() => stopOpenArtifactMutation.mutate()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <SquareIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '停止服务' : 'Stop service'}</span>
                </Button>
              )}
              <Button
                disabled={openArtifactStatusQuery.isFetching}
                onClick={() => { void openArtifactStatusQuery.refetch() }}
                size="icon-xs"
                title={zh ? '刷新状态与文件列表' : 'Refresh status'}
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className={openArtifactStatusQuery.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
              </Button>
              <Button
                onClick={() => onNavigate('/settings/developer/canvas')}
                size="xs"
                type="button"
                variant="outline"
              >
                <SettingsIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '画布设置' : 'Settings'}</span>
              </Button>
            </div>
          </div>
        </CardHeader>
        {(!pluginWriteAllowed || !localFileExportAllowed) ? (
          <CardContent className="space-y-2 pt-0">
            {!pluginWriteAllowed ? (
              <Alert data-testid="canvas-write-policy-blocked-alert">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription className="text-xs">
                  {zh
                    ? '插件把数据写出业务库已被部署策略关闭，已禁灰协作画布启用、新建与修改操作。'
                    : 'Plugin write-out of business DB is closed by deployment policy; enabling, creating, and modifying Canvas items are disabled.'}
                </AlertDescription>
              </Alert>
            ) : null}
            {!localFileExportAllowed ? (
              <Alert data-testid="canvas-export-policy-blocked-alert">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription className="text-xs">
                  {zh
                    ? '导出到本机文件已被部署策略关闭，已禁灰协作画布导出与打开视图入口。'
                    : 'Local file export is closed by deployment policy; opening and exporting Canvas views are disabled.'}
                </AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        ) : null}

        {(startOpenArtifactMutation.isError || oaStatus?.daemonError) ? (
          <CardContent className="pt-0">
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="text-xs">
                {startOpenArtifactMutation.error instanceof Error
                  ? startOpenArtifactMutation.error.message
                  : oaStatus?.daemonError}
              </AlertDescription>
            </Alert>
          </CardContent>
        ) : null}
      </Card>

      {/* 9 Built-in Type Quick Launchers */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            {zh ? '9 种交互文档（在全屏聊天中创建并分屏实时编辑）' : '9 Interactive Document Types (Create & Edit in Chat)'}
          </h3>
          <span className="text-[11px] text-muted-foreground">
            {zh ? '仅个人空间可用 · 严禁写入真实患者隐私' : 'Personal space only · never enter real PHI'}
          </span>
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {OPEN_ARTIFACT_TYPE_CATALOG.map(typeItem => {
            const TypeIcon = openArtifactTypeIcon(typeItem.id)
            return (
              <Card
                className="flex flex-col justify-between transition-colors hover:border-info/40"
                data-testid={`oa-type-card-${typeItem.id}`}
                key={typeItem.id}
              >
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="flex size-7 items-center justify-center rounded-md border bg-info/10 text-info">
                        <TypeIcon aria-hidden="true" className="size-3.5" />
                      </span>
                      <CardTitle className="text-xs font-semibold">
                        {zh ? typeItem.zhLabel : typeItem.enLabel}
                      </CardTitle>
                    </div>
                    <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
                      {typeItem.exportLabel}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-1 flex-col gap-2.5 pt-0 text-[11px] text-muted-foreground">
                  <p className="leading-relaxed">
                    {zh ? typeItem.zhDescription : typeItem.enDescription}
                  </p>
                  <div className="mt-auto flex items-center justify-end pt-1">
                    <Button
                      agentResponsibility
                      disabled={!pluginWriteAllowed}
                      onClick={() => {
                        if (!pluginWriteAllowed) return
                        if (!oaStatus?.config.enabled) {
                          void startOpenArtifactMutation.mutateAsync().catch(() => undefined)
                        }
                        setChatHandoff({
                          sessionId: null,
                          draft: zh ? typeItem.zhPrompt : typeItem.enPrompt,
                          presentationEnabled: true,
                        })
                        onNavigate('/chat')
                      }}
                      size="xs"
                      title={pluginWriteAllowed
                        ? undefined
                        : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                      type="button"
                      variant="outline"
                    >
                      <PlusIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '新建' : 'Create'}</span>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      </div>

      {/* Local Canvas File Library */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            {zh ? `本地画布文件 (${oaArtifacts.length})` : `Local Canvas Files (${oaArtifacts.length})`}
          </h3>
        </div>
        {!oaStatus?.config.enabled ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
              <p>
                {zh
                  ? '协作画布当前默认关闭，点击上方「启用并启动」后即可查看本机已创建的演示文稿、表格、文档与白板文件。'
                  : 'Canvas is disabled by default. Click "Enable & Start" above to browse local slides, sheets, docs, and whiteboards.'}
              </p>
            </CardContent>
          </Card>
        ) : oaArtifacts.length === 0 ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
              <p>
                {zh
                  ? '尚无协作画布文件。选择上方任意类型卡即可在全屏聊天中创建并实时编辑。'
                  : 'No Canvas files yet. Pick any type card above to create one in Chat.'}
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {oaArtifacts.map(item => {
              const ItemIcon = openArtifactTypeIcon(item.type)
              return (
                <Card className="flex flex-col overflow-hidden" key={item.id}>
                  <div className="relative flex aspect-[2/1] w-full items-center justify-center overflow-hidden border-b bg-muted/40">
                    {item.hasThumbnail && localFileExportAllowed ? (
                      <img
                        alt={item.title}
                        className="size-full object-cover"
                        src={openArtifactThumbnailUrl(item.id, item.thumbnailStamp)}
                      />
                    ) : (
                      <span className="flex size-10 items-center justify-center rounded-lg border bg-background text-info">
                        <ItemIcon aria-hidden="true" className="size-5" />
                      </span>
                    )}
                    <Badge className="absolute top-2 right-2 bg-background/90 text-[10px]" variant="outline">
                      {formatOpenArtifactTypeLabel(item.type, zh)}
                    </Badge>
                  </div>
                  <CardContent className="flex flex-1 flex-col gap-2 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 text-xs font-semibold text-foreground">
                        {item.title}
                      </span>
                      {item.pinned ? (
                        <Badge className="h-4 shrink-0 px-1 text-[10px]" variant="secondary">
                          {zh ? '置顶' : 'Pinned'}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {item.updatedAt ? formatRelativeTime(item.updatedAt, zh) : ''}
                    </div>
                    <div className="mt-auto flex items-center justify-between gap-1 border-t pt-2">
                      <div className="flex items-center gap-1">
                        <Button
                          agentResponsibility
                          aria-label={item.pinned ? (zh ? '取消置顶' : 'Unpin') : (zh ? '置顶' : 'Pin')}
                          disabled={pinOpenArtifactMutation.isPending || !pluginWriteAllowed}
                          onClick={() => pinOpenArtifactMutation.mutate({ id: item.id, pinned: !item.pinned })}
                          size="icon-xs"
                          title={pluginWriteAllowed
                            ? undefined
                            : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                          type="button"
                          variant={item.pinned ? 'secondary' : 'ghost'}
                        >
                          <PinIcon aria-hidden="true" className="size-3" />
                        </Button>
                        <Button
                          agentResponsibility
                          aria-label={zh ? `删除 ${item.title}` : `Delete ${item.title}`}
                          disabled={deleteOpenArtifactMutation.isPending || !pluginWriteAllowed}
                          onClick={() => deleteOpenArtifactMutation.mutate(item.id)}
                          size="icon-xs"
                          title={pluginWriteAllowed
                            ? undefined
                            : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon aria-hidden="true" className="size-3" />
                        </Button>
                      </div>
                      <Button
                        data-testid={`oa-open-artifact-${item.id}`}
                        disabled={!localFileExportAllowed}
                        onClick={() => {
                          if (!localFileExportAllowed) return
                          setChatHandoff({
                            sessionId: item.sessionId,
                            draft: null,
                            presentationEnabled: true,
                            openArtifactTarget: {
                              artifactId: item.id,
                              url: item.url,
                              viewUrl: item.viewUrl,
                              title: item.title,
                              artifactType: item.type,
                            },
                          })
                          onNavigate('/chat')
                        }}
                        size="xs"
                        title={localFileExportAllowed
                          ? undefined
                          : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export is closed by deployment policy')}
                        type="button"
                        variant="outline"
                      >
                        <ExternalLinkIcon aria-hidden="true" className="size-3" />
                        <span>{zh ? '在聊天中编辑' : 'Edit in Chat'}</span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
