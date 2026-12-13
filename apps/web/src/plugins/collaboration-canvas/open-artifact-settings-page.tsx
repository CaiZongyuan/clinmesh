import type { OpenArtifactConfig, OpenArtifactDaemonState } from '@clinmesh/contracts/open-artifact'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@clinmesh/ui/components/collapsible'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleAlertIcon,
  FolderIcon,
  LayersIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldAlertIcon,
  SquareIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  getOpenArtifactStatus,
  OPEN_ARTIFACT_TYPE_CATALOG,
  resetOpenArtifactConfig,
  restartOpenArtifactDaemon,
  startOpenArtifactDaemon,
  stopOpenArtifactDaemon,
  updateOpenArtifactConfig,
} from './open-artifact-api.ts'
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

function serviceStateBadge(state: OpenArtifactDaemonState, zh: boolean): {
  label: string
  variant: 'default' | 'secondary' | 'outline' | 'destructive'
} {
  switch (state) {
    case 'connected':
      return { label: zh ? '运行中' : 'Running', variant: 'default' }
    case 'connecting':
      return { label: zh ? '启动中…' : 'Starting…', variant: 'secondary' }
    case 'stopped':
      return { label: zh ? '已启用（未启动）' : 'Enabled (Stopped)', variant: 'outline' }
    case 'error':
      return { label: zh ? '服务异常' : 'Service Error', variant: 'destructive' }
    case 'disabled':
      return { label: zh ? '默认关闭' : 'Disabled', variant: 'secondary' }
  }
}

export function OpenArtifactSettingsPage({
  locale,
}: {
  locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<OpenArtifactConfig | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)

  const statusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    queryFn: ({ signal }) => getOpenArtifactStatus(signal),
  })
  const capabilitiesQuery = useRuntimeCapabilities()
  const pluginWriteAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'plugin-write-business-db')
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')

  useEffect(() => {
    if (statusQuery.data?.config) {
      setDraft({ ...statusQuery.data.config })
    }
  }, [statusQuery.data?.config])

  const syncStatusCache = (data: Awaited<ReturnType<typeof getOpenArtifactStatus>>, message: string) => {
    queryClient.setQueryData(['open-artifact-status'], data)
    setDraft({ ...data.config })
    setErrorMessage(null)
    setNotice(message)
    void queryClient.invalidateQueries({ queryKey: ['open-artifact-list'] })
  }

  const handleMutationError = (err: unknown) => {
    setNotice(null)
    setErrorMessage(err instanceof Error ? err.message : String(err))
  }

  const saveConfigMutation = useMutation({
    mutationFn: (next: OpenArtifactConfig) => updateOpenArtifactConfig(next),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '协作画布设置已保存并立即生效。' : 'Canvas settings saved and applied.',
    ),
    onError: handleMutationError,
  })

  const resetConfigMutation = useMutation({
    mutationFn: () => resetOpenArtifactConfig(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已恢复默认设置（默认关闭）。' : 'Restored default settings (disabled by default).',
    ),
    onError: handleMutationError,
  })

  const startDaemonMutation = useMutation({
    mutationFn: () => startOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '本地编辑服务已启动并就绪。' : 'Local editing service started and ready.',
    ),
    onError: handleMutationError,
  })

  const stopDaemonMutation = useMutation({
    mutationFn: () => stopOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已停止本地编辑服务。' : 'Stopped local editing service.',
    ),
    onError: handleMutationError,
  })

  const restartDaemonMutation = useMutation({
    mutationFn: () => restartOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已重启本地编辑服务。' : 'Restarted local editing service.',
    ),
    onError: handleMutationError,
  })

  const status = statusQuery.data ?? null
  const savedConfig = status?.config ?? null
  const isDirty = draft !== null && savedConfig !== null && (
    draft.enabled !== savedConfig.enabled
    || draft.autoStart !== savedConfig.autoStart
    || draft.allowInClinicalDrawer !== savedConfig.allowInClinicalDrawer
    || draft.allowRemoteTypes !== savedConfig.allowRemoteTypes
  )
  const serviceBusy = startDaemonMutation.isPending
    || stopDaemonMutation.isPending
    || restartDaemonMutation.isPending

  const stateMeta = status ? serviceStateBadge(status.daemonState, zh) : null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto flex max-w-4xl flex-col gap-6">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <LayersIcon aria-hidden="true" className="size-4 text-info" />
              <h1 className="text-lg font-semibold text-foreground">
                {zh ? '协作画布' : 'Canvas'}
              </h1>
              <SettingsScopeBadge locale={locale} scope="workspace" />
            </div>
            <p className="text-xs text-muted-foreground">
              {zh
                ? '在全屏聊天与个人空间中，直接创建、在线编辑、批注并导出演示文稿、电子表格、协同文档、数据看板与白板等交互文件。'
                : 'Create, edit, comment on, and export interactive slides, sheets, docs, dashboards, and whiteboards directly in Chat and Personal Space.'}
            </p>
          </div>
          <Button
            disabled={statusQuery.isFetching}
            onClick={() => { void statusQuery.refetch() }}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCwIcon aria-hidden="true" className={statusQuery.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{zh ? '刷新状态' : 'Refresh'}</span>
          </Button>
        </div>

        {/* Data Boundary Callout */}
        <Alert>
          <ShieldAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '数据范围说明' : 'Data Boundary'}</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">
            {zh
              ? '协作画布文件保存在本机独立目录，不写入模拟病例库；请勿填写真实患者隐私或密钥，对临床核心业务保持只读。'
              : 'Canvas files are stored in an isolated local folder outside the synthetic case database. Never enter real patient PHI or secrets; clinical records remain strictly read-only.'}
          </AlertDescription>
        </Alert>

        {!pluginWriteAllowed ? (
          <Alert data-testid="canvas-write-policy-blocked-alert">
            <ShieldAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '插件写出业务库已被部署策略关闭' : 'Plugin write-out closed by deployment policy'}</AlertTitle>
            <AlertDescription className="text-xs">
              {zh
                ? '插件把数据写出业务库已被部署策略关闭，协作画布启用与本地编辑服务启动入口已禁灰。如需使用，请联系管理员在「模块与数据包 → 部署策略」中开启。'
                : 'Plugin write-out of business DB is closed by deployment policy. Enabling Canvas and starting the local editing service are disabled.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {!localFileExportAllowed ? (
          <Alert data-testid="canvas-export-policy-blocked-alert">
            <ShieldAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '画布导出已被部署策略关闭' : 'Canvas export closed by deployment policy'}</AlertTitle>
            <AlertDescription className="text-xs">
              {zh
                ? '导出到本机文件已被部署策略关闭，当前岗位无法导出或在新标签页打开协作画布文件。'
                : 'Local file export is closed by deployment policy; exporting or opening Canvas files externally is disabled for this role.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {notice ? (
          <Alert data-testid="open-artifact-settings-notice">
            <CheckCircle2Icon aria-hidden="true" />
            <AlertDescription className="text-xs">{notice}</AlertDescription>
          </Alert>
        ) : null}

        {errorMessage || status?.daemonError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '服务或配置异常' : 'Service or configuration error'}</AlertTitle>
            <AlertDescription className="text-xs">
              {errorMessage ?? status?.daemonError}
            </AlertDescription>
          </Alert>
        ) : null}

        {statusQuery.isLoading || draft === null || status === null ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-36 w-full rounded-lg" />
            <Skeleton className="h-48 w-full rounded-lg" />
          </div>
        ) : (
          <>
            {/* Section 1: Switch & Policy */}
            <SettingsSection
              description={zh
                ? '默认关闭，未开启时不产生额外资源占用；开启后仅在个人空间（全屏聊天、个人智能体工作台）生效。'
                : 'Disabled by default with zero background overhead. When enabled, available in Chat and Personal Space.'}
              title={zh ? '启用与使用范围' : 'Activation & Scope'}
            >
              <SettingsCard>
                <SettingsRow
                  description={zh
                    ? '开启后，助手可在支持可视化展示的个人对话中创建并实时编辑交互文档。'
                    : 'Allow assistants in personal sessions to create and edit interactive documents.'}
                  label={zh ? '启用协作画布' : 'Enable Canvas'}
                >
                  <Switch
                    aria-label={zh ? '启用协作画布' : 'Enable Canvas'}
                    checked={draft.enabled}
                    data-testid="oa-toggle-enabled"
                    disabled={!pluginWriteAllowed && !draft.enabled}
                    onCheckedChange={checked => {
                      if (checked && !pluginWriteAllowed) return
                      setDraft(curr => (curr ? { ...curr, enabled: checked } : curr))
                    }}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '首次创建或打开画布文件时，自动在后台启动本机编辑服务。'
                    : 'Automatically start the local editing service when creating or opening a Canvas document.'}
                  label={zh ? '使用时自动启动服务' : 'Start editing service automatically'}
                >
                  <Switch
                    aria-label={zh ? '使用时自动启动服务' : 'Start editing service automatically'}
                    checked={draft.autoStart}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, autoStart: checked } : curr))}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '默认关闭，保持门诊／住院侧栏轻快专注；需要边接诊边制作文档时可手动开启。'
                    : 'Off by default to keep outpatient and inpatient clinical drawers fast and focused.'}
                  label={zh ? '允许在临床抽屉中使用' : 'Allow in clinical workbench drawer'}
                >
                  <Switch
                    aria-label={zh ? '允许在临床抽屉中使用' : 'Allow in clinical workbench drawer'}
                    checked={draft.allowInClinicalDrawer}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, allowInClinicalDrawer: checked } : curr))}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '默认关闭，仅使用内置 9 种文档类型，不加载来自外部服务器的扩展模板。'
                    : 'Off by default; restricts Canvas to the 9 built-in document types only.'}
                  label={zh ? '允许第三方扩展类型（高风险）' : 'Allow third-party extension types (high risk)'}
                >
                  <Switch
                    aria-label={zh ? '允许第三方扩展类型（高风险）' : 'Allow third-party extension types (high risk)'}
                    checked={draft.allowRemoteTypes}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, allowRemoteTypes: checked } : curr))}
                  />
                </SettingsRow>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t px-4 py-3">
                  <Button
                    agentResponsibility
                    disabled={resetConfigMutation.isPending}
                    onClick={() => resetConfigMutation.mutate()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '恢复默认' : 'Reset defaults'}</span>
                  </Button>
                  <Button
                    agentResponsibility
                    data-testid="oa-save-config"
                    disabled={!isDirty || saveConfigMutation.isPending || (draft.enabled && !pluginWriteAllowed)}
                    onClick={() => saveConfigMutation.mutate(draft)}
                    size="sm"
                    title={draft.enabled && !pluginWriteAllowed
                      ? (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')
                      : undefined}
                    type="button"
                  >
                    <SaveIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '保存设置' : 'Save settings'}</span>
                  </Button>
                </div>
              </SettingsCard>
            </SettingsSection>

            {/* Section 2: Local Service Lifecycle & Collapsible Diagnostics */}
            <SettingsSection
              description={zh
                ? '管理本机交互编辑服务的运行状态。'
                : 'Manage the local interactive editing service.'}
              title={zh ? '本地编辑服务' : 'Local Editing Service'}
            >
              <SettingsCard>
                <SettingsRow
                  description={status.daemonState === 'connected'
                    ? (zh ? '本机编辑服务运行正常，可随时在聊天中打开与保存文件。' : 'Local editing service is running and ready for editing and saving.')
                    : (zh ? '服务未启动，可在启用后按需自动拉起或手动启动。' : 'Service is not running. It starts on demand when enabled, or start it manually.')}
                  label={zh ? '运行状态' : 'Service status'}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {stateMeta ? <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge> : null}
                    <Button
                      agentResponsibility
                      data-testid="oa-start-daemon"
                      disabled={serviceBusy || !status.runtimeAvailable || !pluginWriteAllowed}
                      onClick={() => startDaemonMutation.mutate()}
                      size="xs"
                      title={pluginWriteAllowed
                        ? undefined
                        : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                      type="button"
                      variant={status.daemonState === 'connected' ? 'outline' : 'default'}
                    >
                      <PlayIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '启动服务' : 'Start'}</span>
                    </Button>
                    <Button
                      agentResponsibility
                      disabled={serviceBusy || status.daemonState !== 'connected' || !pluginWriteAllowed}
                      onClick={() => restartDaemonMutation.mutate()}
                      size="xs"
                      title={pluginWriteAllowed
                        ? undefined
                        : (zh ? '插件把数据写出业务库已被部署策略关闭' : 'Plugin write-out is closed by deployment policy')}
                      type="button"
                      variant="outline"
                    >
                      <RefreshCwIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '重启' : 'Restart'}</span>
                    </Button>
                    <Button
                      agentResponsibility
                      disabled={serviceBusy || status.daemonState === 'disabled' || status.daemonState === 'stopped'}
                      onClick={() => stopDaemonMutation.mutate()}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <SquareIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '停止' : 'Stop'}</span>
                    </Button>
                  </div>
                </SettingsRow>

                <Collapsible onOpenChange={setDiagnosticsOpen} open={diagnosticsOpen}>
                  <div className="border-t px-4 py-2.5">
                    <CollapsibleTrigger
                      className="w-full justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
                      data-testid="canvas-diagnostics-trigger"
                    >
                      <span>{zh ? '诊断信息' : 'Diagnostics'}</span>
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={`size-3.5 transition-transform ${diagnosticsOpen ? 'rotate-90' : ''}`}
                      />
                    </CollapsibleTrigger>
                  </div>
                  <CollapsiblePanel data-testid="canvas-diagnostics-panel">
                    <div className="divide-y border-t bg-muted/20">
                      <SettingsRow
                        description={zh ? '当前本机编辑服务的访问地址。' : 'Active local address of the editing service.'}
                        label={zh ? '服务地址' : 'Local endpoint'}
                      >
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {status.daemonUrl ?? (zh ? '未启动' : 'Not running')}
                        </span>
                      </SettingsRow>

                      <SettingsRow
                        description={zh ? '随工作区内置的文档编辑引擎版本。' : 'Built-in document editing runtime version.'}
                        label={zh ? '内置引擎版本' : 'Built-in runtime'}
                      >
                        <Badge variant={status.runtimeAvailable ? 'secondary' : 'destructive'}>
                          {status.runtimeAvailable
                            ? `v${status.runtimeVersion ?? 'unknown'}`
                            : (zh ? '未检测到' : 'Not found')}
                        </Badge>
                      </SettingsRow>

                      <SettingsRow
                        description={zh ? '保存协作画布文件的本机独立目录。' : 'Isolated local directory for Canvas files.'}
                        label={zh ? '本地存储目录' : 'Storage directory'}
                      >
                        <span className="inline-flex max-w-sm items-center gap-1.5 truncate font-mono text-[11px] text-muted-foreground">
                          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className="truncate">{status.workspaceDir}</span>
                        </span>
                      </SettingsRow>

                      <SettingsRow
                        description={zh ? '编辑器面板仅允许加载以下受信任本地来源。' : 'Editor pane only loads frames from these trusted local origins.'}
                        label={zh ? '受信任来源' : 'Trusted origins'}
                      >
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {status.embedOrigins.length === 0 ? (
                            <span className="text-xs text-muted-foreground">
                              {zh ? '启动服务后自动生成' : 'Generated on start'}
                            </span>
                          ) : status.embedOrigins.map(origin => (
                            <Badge className="font-mono text-[10px]" key={origin} variant="outline">
                              {origin}
                            </Badge>
                          ))}
                        </div>
                      </SettingsRow>
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              </SettingsCard>
            </SettingsSection>

            {/* Section 3: Supported 9 Built-in Document Types */}
            <SettingsSection
              description={zh
                ? '可在全屏聊天中直接向助手提出需求，或从「个人智能体工作台 → 协作画布」一键发起。'
                : 'Ask the assistant directly in Chat, or quick-launch any type from Personal Space → Canvas.'}
              title={zh ? '支持的 9 种文档类型' : 'Supported Document Types (9)'}
            >
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {OPEN_ARTIFACT_TYPE_CATALOG.map(item => {
                  const installed = status.types.some(t => t.id === item.id)
                  return (
                    <div
                      className="flex flex-col gap-1 rounded-lg border bg-card p-3 text-xs"
                      key={item.id}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {zh ? item.zhLabel : item.enLabel}
                        </span>
                        <Badge className="h-4 px-1.5 font-mono text-[10px]" variant={installed ? 'default' : 'outline'}>
                          {item.exportLabel}
                        </Badge>
                      </div>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {zh ? item.zhDescription : item.enDescription}
                      </p>
                    </div>
                  )
                })}
              </div>
            </SettingsSection>
          </>
        )}
      </div>
    </div>
  )
}
