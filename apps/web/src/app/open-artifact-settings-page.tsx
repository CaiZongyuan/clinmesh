import type { OpenArtifactConfig, OpenArtifactDaemonState } from '@clinmesh/contracts/open-artifact'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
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
} from './assistant/open-artifact-api.ts'
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
} from './settings-layout.tsx'
import type { WorkspaceLocale } from './workspace-i18n.ts'

function daemonStateBadge(state: OpenArtifactDaemonState, zh: boolean): {
  label: string
  variant: 'default' | 'secondary' | 'outline' | 'destructive'
} {
  switch (state) {
    case 'connected':
      return { label: zh ? '已连接运行中' : 'Connected', variant: 'default' }
    case 'connecting':
      return { label: zh ? '连接中…' : 'Connecting…', variant: 'secondary' }
    case 'stopped':
      return { label: zh ? '已启用（待启动）' : 'Enabled (Stopped)', variant: 'outline' }
    case 'error':
      return { label: zh ? '守护进程异常' : 'Daemon Error', variant: 'destructive' }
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

  const statusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    queryFn: ({ signal }) => getOpenArtifactStatus(signal),
  })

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
      zh ? 'Open Artifact 配置已保存并实时生效。' : 'Open Artifact settings saved and applied.',
    ),
    onError: handleMutationError,
  })

  const resetConfigMutation = useMutation({
    mutationFn: () => resetOpenArtifactConfig(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已恢复默认配置（默认关闭）。' : 'Restored default configuration (disabled by default).',
    ),
    onError: handleMutationError,
  })

  const startDaemonMutation = useMutation({
    mutationFn: () => startOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '本地 Open Artifact 守护进程已启动并建立 Harness 连接。' : 'Local Open Artifact daemon started and connected.',
    ),
    onError: handleMutationError,
  })

  const stopDaemonMutation = useMutation({
    mutationFn: () => stopOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已停止本地 Open Artifact 守护进程连接。' : 'Stopped local Open Artifact daemon.',
    ),
    onError: handleMutationError,
  })

  const restartDaemonMutation = useMutation({
    mutationFn: () => restartOpenArtifactDaemon(),
    onSuccess: data => syncStatusCache(
      data,
      zh ? '已重启本地 Open Artifact 守护进程。' : 'Restarted local Open Artifact daemon.',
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
  const daemonBusy = startDaemonMutation.isPending
    || stopDaemonMutation.isPending
    || restartDaemonMutation.isPending

  const stateMeta = status ? daemonStateBadge(status.daemonState, zh) : null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto flex max-w-4xl flex-col gap-6">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <LayersIcon aria-hidden="true" className="size-4 text-info" />
              <h1 className="text-lg font-semibold text-foreground">
                {zh ? 'Open Artifact 工作室（可选插件）' : 'Open Artifact Studio (Optional Harness)'}
              </h1>
              <SettingsScopeBadge locale={locale} scope="workspace" />
            </div>
            <p className="text-xs text-muted-foreground">
              {zh
                ? '以官方 @open-artifact/harness-kit L3/L4 协议接入本机 Open Artifact 守护进程，在全屏聊天与个人智能体工作台提供 Slides、Sheets、Docs、Data、Whiteboard、Design、Design System、Motion、Page 共 9 种富编辑器、双向批注唤醒与多格式导出。'
                : 'Connects to the local Open Artifact daemon via @open-artifact/harness-kit L3/L4 for 9 interactive editors (Slides, Sheets, Docs, Data, Whiteboard, Design, Design System, Motion, Page), bidirectional comment wakes, and multi-format export.'}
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

        {/* Security & Data Isolation Callout */}
        <Alert>
          <ShieldAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '安全边界与数据隔离说明' : 'Security & Data Isolation Boundary'}</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">
            {zh
              ? 'Open Artifact 由本机独立守护进程托管，其产物文件位于受限工作区目录（不在 ClinMesh SQLite 病例库或 Epoch 隔离域内），严禁写入真实患者隐私或密钥；患者代理（Patient Agent）零暴露，且工具链对 ClinMesh 临床核心状态严格只读。文件读写工具受规范路径监禁，仅允许访问守护进程已登记的产物根目录及只读类型规范。'
              : 'Open Artifact runs as an external local daemon outside ClinMesh SQLite / Epoch isolation. Never store real patient PHI or secrets inside it. Patient Agent has zero exposure, and file tools are strictly path-jailed to daemon-tracked artifact roots and read-only type guides.'}
          </AlertDescription>
        </Alert>

        {notice ? (
          <Alert data-testid="open-artifact-settings-notice">
            <CheckCircle2Icon aria-hidden="true" />
            <AlertDescription className="text-xs">{notice}</AlertDescription>
          </Alert>
        ) : null}

        {errorMessage || status?.daemonError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '守护进程或配置异常' : 'Daemon or configuration error'}</AlertTitle>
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
                ? '默认完全关闭，不启动守护进程、不向模型注入工具定义或系统提示词。开启后仅在个人空间（/chat、/agents）生效。'
                : 'Disabled by default with zero daemon or prompt overhead. When enabled, activates in /chat and /agents.'}
              title={zh ? '启用开关与作用域策略' : 'Activation & Scope Policy'}
            >
              <SettingsCard>
                <SettingsRow
                  description={zh
                    ? '开启后允许助手在已开启可视化的个人会话中使用 Artifact / ArtifactData / ArtifactComments 及受限文件工具。'
                    : 'Allow assistants in presentation-enabled personal sessions to use Open Artifact tools.'}
                  label={zh ? '启用 Open Artifact 工作室集成' : 'Enable Open Artifact Studio'}
                >
                  <Switch
                    aria-label={zh ? '启用 Open Artifact 工作室集成' : 'Enable Open Artifact Studio'}
                    checked={draft.enabled}
                    data-testid="oa-toggle-enabled"
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, enabled: checked } : curr))}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '启用状态下首次调用工具或打开产物时，自动拉起本机内嵌的 @open-artifact/cli 守护进程。'
                    : 'Automatically start the bundled local @open-artifact/cli daemon when first needed.'}
                  label={zh ? '按需自动启动本地守护进程' : 'Auto-start local daemon on demand'}
                >
                  <Switch
                    aria-label={zh ? '按需自动启动本地守护进程' : 'Auto-start local daemon on demand'}
                    checked={draft.autoStart}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, autoStart: checked } : curr))}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '默认关闭以保持门诊/住院右侧临床抽屉极速专注；仅在需要边接诊边制作富文档时显式开启。'
                    : 'Off by default to keep outpatient/inpatient clinical drawers fast and focused.'}
                  label={zh ? '允许在临床抽屉会话中使用' : 'Allow in clinical workbench drawer'}
                >
                  <Switch
                    aria-label={zh ? '允许在临床抽屉会话中使用' : 'Allow in clinical workbench drawer'}
                    checked={draft.allowInClinicalDrawer}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, allowInClinicalDrawer: checked } : curr))}
                  />
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '默认拒绝来自远端服务器的第三方产物类型（embed.remote = deny），仅允许本机内置 9 种类型。'
                    : 'Deny remote third-party artifact types by default (embed.remote = deny), permitting local built-in types only.'}
                  label={zh ? '允许远端第三方产物类型（高风险）' : 'Allow remote third-party types'}
                >
                  <Switch
                    aria-label={zh ? '允许远端第三方产物类型（高风险）' : 'Allow remote third-party types'}
                    checked={draft.allowRemoteTypes}
                    disabled={!draft.enabled}
                    onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, allowRemoteTypes: checked } : curr))}
                  />
                </SettingsRow>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t px-4 py-3">
                  <Button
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
                    data-testid="oa-save-config"
                    disabled={!isDirty || saveConfigMutation.isPending}
                    onClick={() => saveConfigMutation.mutate(draft)}
                    size="sm"
                    type="button"
                  >
                    <SaveIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '保存配置' : 'Save settings'}</span>
                  </Button>
                </div>
              </SettingsCard>
            </SettingsSection>

            {/* Section 2: Local Daemon Lifecycle & Runtime Diagnostics */}
            <SettingsSection
              description={zh
                ? '查看本机内嵌 @open-artifact/cli 运行时状态、受控工作区目录与已授权 iframe 嵌入源白名单。'
                : 'Inspect the bundled @open-artifact/cli runtime, workspace root, and authorized iframe embed origins.'}
              title={zh ? '本地守护进程与运行时状态' : 'Local Daemon & Runtime Diagnostics'}
            >
              <SettingsCard>
                <SettingsRow
                  description={status.daemonUrl
                    ? `${zh ? '本地地址：' : 'Local URL: '}${status.daemonUrl}`
                    : (zh ? '守护进程尚未连接（Bearer Token 仅保留于服务端，永不下发浏览器）。' : 'Daemon not connected (bearer token stays server-side only).')}
                  label={zh ? '守护进程连接状态' : 'Daemon status'}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {stateMeta ? <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge> : null}
                    <Button
                      data-testid="oa-start-daemon"
                      disabled={daemonBusy || !status.runtimeAvailable}
                      onClick={() => startDaemonMutation.mutate()}
                      size="xs"
                      type="button"
                      variant={status.daemonState === 'connected' ? 'outline' : 'default'}
                    >
                      <PlayIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '启动并连接' : 'Start & Connect'}</span>
                    </Button>
                    <Button
                      disabled={daemonBusy || status.daemonState !== 'connected'}
                      onClick={() => restartDaemonMutation.mutate()}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <RefreshCwIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '重启' : 'Restart'}</span>
                    </Button>
                    <Button
                      disabled={daemonBusy || status.daemonState === 'disabled' || status.daemonState === 'stopped'}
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

                <SettingsRow
                  description={zh
                    ? '由 pnpm workspace 直接内嵌的 @open-artifact/cli 运行时版本（内置全部 9 种产物类型）。'
                    : 'Bundled @open-artifact/cli runtime version shipping all 9 interactive artifact types.'}
                  label={zh ? '内嵌运行时版本' : 'Bundled runtime'}
                >
                  <Badge variant={status.runtimeAvailable ? 'secondary' : 'destructive'}>
                    {status.runtimeAvailable
                      ? `v${status.runtimeVersion ?? 'unknown'}`
                      : (zh ? '未检测到运行时' : 'Not found')}
                  </Badge>
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '用于绑定 ClinMesh 会话与 Open Artifact 产物的独立工作目录（与 ClinMesh 源码及病例库隔离）。'
                    : 'Isolated workspace folder for Open Artifact projects (separate from ClinMesh source and DB).'}
                  label={zh ? '产物工作区目录' : 'Workspace directory'}
                >
                  <span className="inline-flex max-w-sm items-center gap-1.5 truncate font-mono text-[11px] text-muted-foreground">
                    <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="truncate">{status.workspaceDir}</span>
                  </span>
                </SettingsRow>

                <SettingsRow
                  description={zh
                    ? '前端 iframe 仅允许加载此白名单内的本地起源，拒绝任何未授权 URL。'
                    : 'Frontend iframe loads URLs matching this daemon-authorized origin allowlist only.'}
                  label={zh ? '授权嵌入源白名单 (embedOrigins)' : 'Authorized embedOrigins'}
                >
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {status.embedOrigins.length === 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {zh ? '连接守护进程后自动协商' : 'Negotiated on connect'}
                      </span>
                    ) : status.embedOrigins.map(origin => (
                      <Badge className="font-mono text-[10px]" key={origin} variant="outline">
                        {origin}
                      </Badge>
                    ))}
                  </div>
                </SettingsRow>
              </SettingsCard>
            </SettingsSection>

            {/* Section 3: Supported 9 Built-in Artifact Types */}
            <SettingsSection
              description={zh
                ? '连接守护进程后自动加载；在 /chat 中输入 /open-artifact <类型> 或从「个人智能体工作台 → Open Artifact 工作室」一键发起。'
                : 'Loaded automatically when connected; invoke via /open-artifact <type> in /chat or launch from /agents.'}
              title={zh ? '支持的 9 种交互产物类型' : 'Supported 9 Interactive Artifact Types'}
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
                      <code className="mt-auto pt-1 text-[10px] text-muted-foreground">
                        {item.commandText.trim()}
                      </code>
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
