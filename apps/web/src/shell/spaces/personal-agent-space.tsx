import type { ArtifactKind, ArtifactSummary } from '@clinmesh/contracts/artifacts'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Switch } from '@clinmesh/ui/components/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  LayersIcon,
  LayoutGridIcon,
  ListIcon,
  MicroscopeIcon,
  PinIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SquareIcon,
  StethoscopeIcon,
  Trash2Icon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  agentQueryKeys,
  artifactKindMeta,
  ArtifactPanel,
  createClinicianMemory,
  deleteClinicianMemory,
  exportArtifactToOfflineFile,
  getAgentCapabilities,
  getArtifactDetail,
  getLlmProviderCatalog,
  listAgentSessions,
  listArtifacts,
  listClinicianMemories,
  updateClinicianMemory,
} from '../../features/assistant/index.ts'
import {
  deleteOpenArtifact,
  formatOpenArtifactTypeLabel,
  getOpenArtifactStatus,
  OPEN_ARTIFACT_TYPE_CATALOG,
  openArtifactThumbnailUrl,
  startOpenArtifactDaemon,
  stopOpenArtifactDaemon,
  updateOpenArtifactMetadata,
} from '../../features/assistant/index.ts'
import { openArtifactTypeIcon } from '../../features/assistant/index.ts'
import { useLlmSettings } from '../llm-settings-storage.ts'
import { useSpaceNavigationStore } from '../space-navigation-store.ts'
import type { WorkspaceLocale } from '../workspace-i18n.ts'
import { useChatHandoffStore } from './chat-handoff.ts'

type AgentTab = 'profiles' | 'artifacts' | 'open-artifact' | 'memory' | 'skills'
type ArtifactKindFilter = 'all' | ArtifactKind
type ArtifactViewLayout = 'grid' | 'list'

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

function ArtifactPreviewBanner({ kind, zh }: { kind: ArtifactKind; zh: boolean }): React.JSX.Element {
  const { label, Icon } = artifactKindMeta(kind, zh)
  const toneClass = kind === 'html'
    ? 'from-primary/10 via-info/5 to-card'
    : kind === 'svg'
      ? 'from-info/12 via-primary/5 to-card'
      : kind === 'markdown'
        ? 'from-success/10 via-muted/40 to-card'
        : 'from-warning/10 via-muted/40 to-card'

  return (
    <div
      className={`relative flex aspect-[2/1] w-full flex-col justify-between overflow-hidden rounded-t-lg border-b bg-gradient-to-br p-3 ${toneClass}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex size-7 items-center justify-center rounded-md border bg-background/85 text-primary shadow-2xs">
          <Icon aria-hidden="true" className="size-3.5" />
        </span>
        <Badge className="bg-background/80 text-[10px]" variant="outline">
          {label}
        </Badge>
      </div>
      {/* Subtle geometric preview motif */}
      <div aria-hidden="true" className="flex flex-col gap-1.5 opacity-75">
        <div className="h-1.5 w-3/5 rounded-full bg-foreground/15" />
        <div className="h-1.5 w-4/5 rounded-full bg-foreground/10" />
        <div className="h-1.5 w-2/5 rounded-full bg-primary/20" />
      </div>
    </div>
  )
}

export function PersonalAgentSpace({
  locale,
  session,
  clinicalHomePath,
  onNavigate,
}: {
  locale: WorkspaceLocale
  session: SessionContext
  clinicalHomePath: string
  onNavigate: (path: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const llmSettings = useLlmSettings()
  const setChatHandoff = useChatHandoffStore(s => s.setHandoff)
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)
  const [tab, setTab] = useState<AgentTab>('profiles')
  const [newMemoryText, setNewMemoryText] = useState('')
  const [artifactSearch, setArtifactSearch] = useState('')
  const [debouncedArtifactSearch, setDebouncedArtifactSearch] = useState('')
  const [artifactKindFilter, setArtifactKindFilter] = useState<ArtifactKindFilter>('all')
  const [artifactLayout, setArtifactLayout] = useState<ArtifactViewLayout>('grid')
  const [previewArtifact, setPreviewArtifact] = useState<{
    artifactId: string
    versionId: string
    title: string
  } | null>(null)
  const [exportingId, setExportingId] = useState<string | null>(null)

  useEffect(() => {
    reportSpaceView('agents', {
      activeTab: tab,
      availableTabs: [
        { value: 'profiles', label: zh ? '我的智能体与模型' : 'Agents & Models', active: tab === 'profiles' },
        { value: 'artifacts', label: zh ? '我的产物' : 'Artifacts', active: tab === 'artifacts' },
        { value: 'open-artifact', label: zh ? '协作画布' : 'Canvas', active: tab === 'open-artifact' },
        { value: 'memory', label: zh ? '偏好记忆' : 'Memory', active: tab === 'memory' },
        { value: 'skills', label: zh ? '技能与安全边界' : 'Skills & Guardrails', active: tab === 'skills' },
      ],
      entities: {
        agentSpaceTab: tab,
      },
    })
  }, [reportSpaceView, tab, zh])

  useEffect(() => {
    const trimmed = artifactSearch.trim()
    if (trimmed.length === 0) {
      setDebouncedArtifactSearch('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedArtifactSearch(trimmed), 220)
    return () => window.clearTimeout(timer)
  }, [artifactSearch])

  const actorScope = {
    workspaceId: session.actor.workspaceId,
    epoch: session.actor.epoch,
    roleCode: session.actor.roleCode,
  } as const

  const memoryQueryKey = agentQueryKeys.clinicianMemories({
    workspaceId: session.actor.workspaceId,
    roleCode: session.actor.roleCode,
  })
  const memoryQuery = useQuery({
    queryKey: memoryQueryKey,
    queryFn: ({ signal }) => listClinicianMemories(signal),
  })

  const catalogQuery = useQuery({
    queryKey: agentQueryKeys.llmProviderCatalog(),
    queryFn: ({ signal }) => getLlmProviderCatalog({ signal }),
  })

  const sessionsQuery = useQuery({
    queryKey: agentQueryKeys.sessionListAll(actorScope),
    queryFn: ({ signal }) => listAgentSessions(undefined, signal),
  })

  const artifactsQuery = useQuery({
    queryKey: [
      'artifacts',
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.roleCode,
      artifactKindFilter,
      debouncedArtifactSearch,
    ],
    queryFn: ({ signal }) => listArtifacts({
      kind: artifactKindFilter === 'all' ? undefined : artifactKindFilter,
      search: debouncedArtifactSearch || undefined,
      limit: 48,
    }, signal),
  })

  const capabilitiesQuery = useQuery({
    queryKey: agentQueryKeys.capabilities(session.actor.roleCode),
    queryFn: ({ signal }) => getAgentCapabilities(signal),
    enabled: tab === 'skills',
  })

  const openArtifactStatusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    queryFn: ({ signal }) => getOpenArtifactStatus(signal),
    staleTime: 15_000,
    retry: false,
  })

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

  const createMemoryMutation = useMutation({
    mutationFn: (content: string) =>
      createClinicianMemory({ content, status: 'approved' }),
    onSuccess: data => {
      queryClient.setQueryData(memoryQueryKey, data)
      setNewMemoryText('')
    },
  })

  const updateMemoryMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'approved' | 'disabled' | 'discarded' }) =>
      updateClinicianMemory(id, { status }),
    onSuccess: data => {
      queryClient.setQueryData(memoryQueryKey, data)
    },
  })

  const deleteMemoryMutation = useMutation({
    mutationFn: (id: string) => deleteClinicianMemory(id),
    onSuccess: data => {
      queryClient.setQueryData(memoryQueryKey, data)
    },
  })

  const memories = memoryQuery.data?.items ?? []
  const localProviders = catalogQuery.data?.localProviders ?? []
  const sessionCount = sessionsQuery.data?.sessions.length ?? 0
  const artifacts = artifactsQuery.data?.items ?? []
  const artifactTotal = artifactsQuery.data?.total ?? 0
  const capabilities = capabilitiesQuery.data ?? null
  const oaStatus = openArtifactStatusQuery.data ?? null
  const oaArtifacts = oaStatus?.artifacts ?? []

  const launchAgentInChat = (options: {
    draft?: string
    customInstructions?: string
    presentationEnabled?: boolean
  }) => {
    setChatHandoff({
      draft: options.draft ?? null,
      sessionId: null,
      presentationEnabled: options.presentationEnabled ?? true,
      customInstructions: options.customInstructions ?? null,
    })
    onNavigate('/chat')
  }

  const openArtifactInChat = (item: ArtifactSummary) => {
    setChatHandoff({
      sessionId: null,
      draft: null,
      presentationEnabled: true,
      scope: {
        encounterId: item.encounterId,
        caseId: item.caseId,
        patientId: item.patientId,
      },
      focusedArtifact: {
        artifactId: item.artifactId,
        versionId: item.currentVersionId,
        title: item.title,
      },
    })
    onNavigate('/chat')
  }

  const handleExportArtifactCard = async (item: ArtifactSummary) => {
    setExportingId(item.artifactId)
    try {
      const detail = await getArtifactDetail(item.artifactId)
      await exportArtifactToOfflineFile({
        title: detail.latestVersion.title,
        kind: detail.artifact.kind,
        content: detail.latestVersion.content,
        language: detail.latestVersion.language,
        sources: detail.latestVersion.sources,
        revision: detail.latestVersion.revision,
        artifactId: detail.artifact.artifactId,
      })
    } finally {
      setExportingId(null)
    }
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Top Subheader */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            aria-label={zh ? '个人 Agent 分区' : 'Personal agent sections'}
            onValueChange={values => {
              const next = (values as AgentTab[])[0]
              if (next) setTab(next)
            }}
            size="sm"
            spacing={0}
            value={[tab]}
            variant="outline"
          >
            <ToggleGroupItem data-agent-nav-tab="profiles" value="profiles">
              {zh ? '我的智能体与模型' : 'Agents & Models'}
            </ToggleGroupItem>
            <ToggleGroupItem data-agent-nav-tab="artifacts" value="artifacts">
              {zh ? `我的产物 (${artifactTotal})` : `Artifacts (${artifactTotal})`}
            </ToggleGroupItem>
            <ToggleGroupItem data-agent-nav-tab="open-artifact" data-testid="agents-tab-open-artifact" value="open-artifact">
              {zh
                ? `协作画布${oaArtifacts.length > 0 ? ` (${oaArtifacts.length})` : ''}`
                : `Canvas${oaArtifacts.length > 0 ? ` (${oaArtifacts.length})` : ''}`}
            </ToggleGroupItem>
            <ToggleGroupItem data-agent-nav-tab="memory" value="memory">
              {zh ? `偏好记忆 (${memories.length})` : `Memory (${memories.length})`}
            </ToggleGroupItem>
            <ToggleGroupItem data-agent-nav-tab="skills" value="skills">
              {zh ? '技能与安全边界' : 'Skills & Guardrails'}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">
            {zh ? `持久化会话 ${sessionCount} 条` : `${sessionCount} saved sessions`}
          </Badge>
          <Button onClick={() => onNavigate('/settings/models')} size="sm" type="button" variant="outline">
            <CpuIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '模型与 CLI 配置' : 'Models & CLI'}</span>
          </Button>
        </div>
      </div>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-5xl flex-col gap-5">
          {tab === 'profiles' ? (
            <>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="flex size-8 items-center justify-center rounded-md bg-accent text-accent-foreground">
                          <StethoscopeIcon aria-hidden="true" className="size-4" />
                        </span>
                        <div>
                          <CardTitle className="text-sm">{zh ? '临床工作台助手' : 'Clinical Workbench Assistant'}</CardTitle>
                          <CardDescription className="text-xs">{zh ? '右侧抽屉 · 快速门诊默认零冗余' : 'Right drawer · fast outpatient default'}</CardDescription>
                        </div>
                      </div>
                      <Badge variant="secondary">{llmSettings.mockMode ? 'Mock' : zh ? '就绪' : 'Ready'}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3 text-xs text-muted-foreground">
                    <p>
                      {zh
                        ? '默认关闭重型可视化与产物工具以保证门诊操作极速响应；自动协助整理 12 字段病历草稿并守卫一键确认红线，需要时可单会话随时开启图表与产物。'
                        : 'Defaults to fast zero-overhead outpatient charting and confirmation gates; interactive widgets & artifacts can be enabled per session anytime.'}
                    </p>
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[11px]">{llmSettings.assistant.modelId || 'Default model'}</span>
                      <Button onClick={() => onNavigate(clinicalHomePath)} size="xs" type="button" variant="outline">
                        {zh ? '打开工作台' : 'Open Clinic'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="flex size-8 items-center justify-center rounded-md bg-accent text-accent-foreground">
                          <ShieldCheckIcon aria-hidden="true" className="size-4" />
                        </span>
                        <div>
                          <CardTitle className="text-sm">{zh ? '处方与 DRG 质控顾问' : 'Rx & DRG Quality Reviewer'}</CardTitle>
                          <CardDescription className="text-xs">{zh ? '全屏聊天 · 已开启交互图与产物' : 'Full-screen chat · GenUI + Artifacts on'}</CardDescription>
                        </div>
                      </div>
                      <Badge variant="secondary">{zh ? '可视化就绪' : 'Visual Ready'}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3 text-xs text-muted-foreground">
                    <p>
                      {zh
                        ? '用于独立复核抗菌药物选择、交叉过敏风险、肾功能剂量调整与住院 DRG 分组推演，可直接生成交互情景对比卡片与离线导出报告。'
                        : 'Reviews antibiotic regimens, allergy cross-reactivity, renal dosing, and inpatient DRG what-if comparisons with exportable artifacts.'}
                    </p>
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[11px]">GenUI + Artifacts</span>
                      <Button
                        onClick={() => launchAgentInChat({
                          presentationEnabled: true,
                          customInstructions: zh
                            ? '你现在担任处方安全与 DRG 临床质控顾问。回答须重点核查过敏禁忌、肾功能剂量调整、指南循证等级与 DRG 分组/权重影响；如涉及多指标对比或假设推演，优先调用 show_widget 或 create_artifact 输出结构化只读可视化视图并标注依据来源。'
                            : 'Act as a clinical medication safety & DRG quality reviewer. Highlight allergy contraindications, renal dosing, guideline evidence, and use show_widget or create_artifact for comparisons with explicit source provenance.',
                          draft: zh
                            ? '请以处方与 DRG 质控顾问身份，帮我核查以下用药与分组情景，并生成对比分析视图：'
                            : 'As a medication & DRG quality reviewer, audit the following regimen and produce a visual comparison: ',
                        })}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {zh ? '在聊天页启动' : 'Launch in Chat'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="flex size-8 items-center justify-center rounded-md bg-accent text-accent-foreground">
                          <MicroscopeIcon aria-hidden="true" className="size-4" />
                        </span>
                        <div>
                          <CardTitle className="text-sm">{zh ? '科研队列与病例复盘员' : 'Cohort & Case Analyst'}</CardTitle>
                          <CardDescription className="text-xs">{zh ? '科研空间衔接 · 趋势与汇报产物' : 'Research handoff · charts & reports'}</CardDescription>
                        </div>
                      </div>
                      <Badge variant="secondary">{zh ? '可视化就绪' : 'Visual Ready'}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3 text-xs text-muted-foreground">
                    <p>
                      {zh
                        ? '支持从「临床科研」筛选脱敏合成患者队列并带入全屏聊天，生成检验趋势图、病程时间轴与可版本迭代的教学复盘产物。'
                        : 'Analyzes filtered synthetic patient cohorts from Research to produce lab trends, timelines, and versioned teaching artifacts.'}
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <Button
                        onClick={() => launchAgentInChat({
                          presentationEnabled: true,
                          customInstructions: zh
                            ? '你现在担任临床教学与队列复盘分析师。整理病程时间轴、检验趋势与分层统计时，保留原始单位、参考区间与缺失标记，优先使用 create_artifact 沉淀可离线分享的报告或图表。'
                            : 'Act as a clinical case & cohort analyst. Preserve units, reference ranges, and missing values, and produce shareable artifacts via create_artifact.',
                          draft: zh
                            ? '请帮我整理一份结构化的病例复盘与检验趋势可视化报告：'
                            : 'Help me build a structured case review and lab trend visualization artifact: ',
                        })}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {zh ? '直接复盘' : 'Start Review'}
                      </Button>
                      <Button onClick={() => onNavigate('/research')} size="xs" type="button" variant="outline">
                        {zh ? '前往科研空间' : 'Open Research'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </div>

              {/* Local Discovered CLI Providers */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <BotIcon aria-hidden="true" className="size-4 text-info" />
                    <span>{zh ? '本机已发现模型配置（本地 CLI 只读发现）' : 'Discovered Local CLI Providers'}</span>
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {zh
                      ? '只读扫描本机 ~/.pi、~/.claude、~/.codex（绝不暴露密钥），可在临床助手与全屏聊天中无缝切换。'
                      : 'Read-only discovery from local ~/.pi, ~/.claude, and ~/.codex without exposing secrets.'}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {localProviders.length === 0 ? (
                    <div className="text-xs text-muted-foreground">
                      {zh
                        ? '当前未检测到本机 CLI Provider 配置，可前往「设置 → 模型与服务商」配置 BYOK 或启用 Mock 模式。'
                        : 'No local CLI providers detected. Configure BYOK or Mock Mode in Settings → Models.'}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      {localProviders.map(provider => (
                        <div className="rounded-md border bg-muted/30 p-3 text-xs" key={provider.id}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{provider.displayName}</span>
                            <Badge variant="outline">{provider.models.length} models</Badge>
                          </div>
                          <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                            {provider.source}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          ) : null}

          {tab === 'artifacts' ? (
            <div className="flex flex-col gap-4">
              {/* Library Toolbar (open-artifact inspired) */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-1 flex-wrap items-center gap-2">
                  <div className="relative min-w-52 flex-1 sm:max-w-xs">
                    <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      aria-label={zh ? '搜索临床产物标题' : 'Search artifacts by title'}
                      className="h-8 pl-8 text-xs"
                      onChange={event => setArtifactSearch(event.currentTarget.value)}
                      placeholder={zh ? '按标题搜索产物…' : 'Search artifacts…'}
                      value={artifactSearch}
                    />
                  </div>
                  <ToggleGroup
                    aria-label={zh ? '按产物类型筛选' : 'Filter artifacts by kind'}
                    onValueChange={values => {
                      const next = (values as ArtifactKindFilter[])[0]
                      if (next) setArtifactKindFilter(next)
                    }}
                    size="sm"
                    spacing={0}
                    value={[artifactKindFilter]}
                    variant="outline"
                  >
                    <ToggleGroupItem value="all">{zh ? '全部' : 'All'}</ToggleGroupItem>
                    <ToggleGroupItem value="html">HTML</ToggleGroupItem>
                    <ToggleGroupItem value="svg">SVG</ToggleGroupItem>
                    <ToggleGroupItem value="markdown">{zh ? '文档' : 'Doc'}</ToggleGroupItem>
                    <ToggleGroupItem value="code">{zh ? '代码' : 'Code'}</ToggleGroupItem>
                  </ToggleGroup>
                </div>

                <div className="flex items-center gap-2">
                  <ToggleGroup
                    aria-label={zh ? '切换网格或列表视图' : 'Switch grid or list view'}
                    onValueChange={values => {
                      const next = (values as ArtifactViewLayout[])[0]
                      if (next) setArtifactLayout(next)
                    }}
                    size="sm"
                    spacing={0}
                    value={[artifactLayout]}
                    variant="outline"
                  >
                    <ToggleGroupItem aria-label={zh ? '网格视图' : 'Grid view'} value="grid">
                      <LayoutGridIcon aria-hidden="true" className="size-3.5" />
                    </ToggleGroupItem>
                    <ToggleGroupItem aria-label={zh ? '列表视图' : 'List view'} value="list">
                      <ListIcon aria-hidden="true" className="size-3.5" />
                    </ToggleGroupItem>
                  </ToggleGroup>

                  <Button
                    onClick={() => launchAgentInChat({ presentationEnabled: true })}
                    size="sm"
                    type="button"
                  >
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '在聊天中新建产物' : 'New Artifact in Chat'}</span>
                  </Button>
                </div>
              </div>

              {artifactsQuery.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '无法加载产物库' : 'Failed to load artifacts'}</AlertTitle>
                  <AlertDescription>{zh ? '请稍后重试或检查服务端状态。' : 'Please retry.'}</AlertDescription>
                </Alert>
              ) : artifacts.length === 0 ? (
                <Card className="border-dashed">
                  <CardContent className="flex flex-col items-center gap-2.5 py-10 text-center">
                    <span className="flex size-10 items-center justify-center rounded-xl border bg-muted/50 text-primary">
                      <SparklesIcon aria-hidden="true" className="size-5" />
                    </span>
                    <div className="text-sm font-medium text-foreground">
                      {zh ? '当前作用域尚无保存的临床分析产物' : 'No saved clinical artifacts in this scope yet'}
                    </div>
                    <p className="max-w-md text-xs text-muted-foreground">
                      {zh
                        ? '在「全屏聊天」中让助手生成检验趋势图、病程时间轴、DRG 情景对比或病历复盘报告，或点击对话小组件上的「保存为产物」，即可在此统一管理版本与离线导出。'
                        : 'Ask the assistant in full-screen chat to create charts, timelines, DRG simulations, or structured reports—or promote any inline widget—to manage versions and offline exports here.'}
                    </p>
                    <Button
                      className="mt-1"
                      onClick={() => launchAgentInChat({ presentationEnabled: true })}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {zh ? '前往全屏聊天生成产物' : 'Open Chat to Create'}
                    </Button>
                  </CardContent>
                </Card>
              ) : artifactLayout === 'grid' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {artifacts.map(item => (
                    <Card
                      className="flex flex-col overflow-hidden transition-shadow hover:shadow-sm"
                      data-cm-library-artifact={item.artifactId}
                      key={item.artifactId}
                    >
                      <Button
                        className="h-auto w-full rounded-none p-0 text-left font-normal hover:bg-transparent"
                        onClick={() => setPreviewArtifact({
                          artifactId: item.artifactId,
                          versionId: item.currentVersionId,
                          title: item.title,
                        })}
                        type="button"
                        variant="ghost"
                      >
                        <ArtifactPreviewBanner kind={item.kind} zh={zh} />
                      </Button>
                      <CardContent className="flex flex-1 flex-col gap-2.5 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <span className="line-clamp-2 text-xs font-semibold text-foreground">
                            {item.title}
                          </span>
                          <Badge className="h-4 shrink-0 px-1.5 font-mono text-[10px]" variant="secondary">
                            v{item.currentRevision}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
                            {item.encounterId || item.caseId
                              ? (zh ? '关联病例' : 'Case bound')
                              : (zh ? '通用产物' : 'General')}
                          </Badge>
                          <span>{formatRelativeTime(item.updatedAt, zh)}</span>
                        </div>
                        <div className="mt-auto flex items-center justify-between gap-1 border-t pt-2">
                          <Button
                            onClick={() => setPreviewArtifact({
                              artifactId: item.artifactId,
                              versionId: item.currentVersionId,
                              title: item.title,
                            })}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <EyeIcon aria-hidden="true" className="size-3" />
                            <span>{zh ? '预览' : 'Preview'}</span>
                          </Button>
                          <div className="flex items-center gap-1">
                            <Button
                              aria-label={zh ? `离线导出 ${item.title}` : `Export ${item.title}`}
                              disabled={exportingId === item.artifactId}
                              onClick={() => { void handleExportArtifactCard(item) }}
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            >
                              <DownloadIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button
                              onClick={() => openArtifactInChat(item)}
                              size="xs"
                              type="button"
                              variant="outline"
                            >
                              <ExternalLinkIcon aria-hidden="true" className="size-3" />
                              <span>{zh ? '继续迭代' : 'Iterate'}</span>
                            </Button>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              ) : (
                <Card>
                  <CardContent className="p-0">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{zh ? '产物标题' : 'Title'}</TableHead>
                          <TableHead>{zh ? '类型' : 'Type'}</TableHead>
                          <TableHead>{zh ? '版本' : 'Rev'}</TableHead>
                          <TableHead>{zh ? '作用域' : 'Scope'}</TableHead>
                          <TableHead>{zh ? '更新时间' : 'Updated'}</TableHead>
                          <TableHead className="text-right">{zh ? '操作' : 'Actions'}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {artifacts.map(item => (
                          <TableRow key={item.artifactId}>
                            <TableCell className="font-medium">{item.title}</TableCell>
                            <TableCell>
                              <Badge variant="outline">{artifactKindMeta(item.kind, zh).label}</Badge>
                            </TableCell>
                            <TableCell className="font-mono text-xs">v{item.currentRevision}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {item.encounterId || item.caseId ? (zh ? '病例绑定' : 'Case') : (zh ? '通用' : 'General')}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {formatRelativeTime(item.updatedAt, zh)}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex justify-end gap-1">
                                <Button
                                  onClick={() => setPreviewArtifact({
                                    artifactId: item.artifactId,
                                    versionId: item.currentVersionId,
                                    title: item.title,
                                  })}
                                  size="xs"
                                  type="button"
                                  variant="ghost"
                                >
                                  {zh ? '预览' : 'Preview'}
                                </Button>
                                <Button
                                  disabled={exportingId === item.artifactId}
                                  onClick={() => { void handleExportArtifactCard(item) }}
                                  size="xs"
                                  type="button"
                                  variant="ghost"
                                >
                                  {zh ? '导出' : 'Export'}
                                </Button>
                                <Button
                                  onClick={() => openArtifactInChat(item)}
                                  size="xs"
                                  type="button"
                                  variant="outline"
                                >
                                  {zh ? '带入聊天' : 'Iterate'}
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              )}
            </div>
          ) : null}

          {tab === 'open-artifact' ? (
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
                          data-testid="studio-enable-start"
                          disabled={startOpenArtifactMutation.isPending || oaStatus?.runtimeAvailable === false}
                          onClick={() => startOpenArtifactMutation.mutate()}
                          size="xs"
                          type="button"
                        >
                          <PlayIcon aria-hidden="true" className="size-3" />
                          <span>{zh ? '启用并启动' : 'Enable & Start'}</span>
                        </Button>
                      ) : (
                        <Button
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
                              onClick={() => {
                                if (!oaStatus?.config.enabled) {
                                  void startOpenArtifactMutation.mutateAsync().catch(() => undefined)
                                }
                                launchAgentInChat({
                                  presentationEnabled: true,
                                  draft: zh ? typeItem.zhPrompt : typeItem.enPrompt,
                                })
                              }}
                              size="xs"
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
                            {item.hasThumbnail ? (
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
                                  aria-label={item.pinned ? (zh ? '取消置顶' : 'Unpin') : (zh ? '置顶' : 'Pin')}
                                  disabled={pinOpenArtifactMutation.isPending}
                                  onClick={() => pinOpenArtifactMutation.mutate({ id: item.id, pinned: !item.pinned })}
                                  size="icon-xs"
                                  type="button"
                                  variant={item.pinned ? 'secondary' : 'ghost'}
                                >
                                  <PinIcon aria-hidden="true" className="size-3" />
                                </Button>
                                <Button
                                  aria-label={zh ? `删除 ${item.title}` : `Delete ${item.title}`}
                                  disabled={deleteOpenArtifactMutation.isPending}
                                  onClick={() => deleteOpenArtifactMutation.mutate(item.id)}
                                  size="icon-xs"
                                  type="button"
                                  variant="ghost"
                                >
                                  <Trash2Icon aria-hidden="true" className="size-3" />
                                </Button>
                              </div>
                              <Button
                                onClick={() => {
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
          ) : null}

          {tab === 'memory' ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <SparklesIcon aria-hidden="true" className="size-4 text-info" />
                  <span>{zh ? '医生长期工作偏好与临床指令记忆' : 'Clinician Long-Term Preference Memory'}</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  {zh
                    ? '直连 /api/agents/memory；所有启用条目会注入临床助手与全屏聊天系统上下文，随时可停用（保留记录）或删除。'
                    : 'Backed directly by /api/agents/memory; enabled entries guide both the clinical assistant drawer and full-screen chat, and can be paused without losing them.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <form
                  className="flex items-center gap-2"
                  onSubmit={event => {
                    event.preventDefault()
                    const trimmed = newMemoryText.trim()
                    if (trimmed.length > 0) createMemoryMutation.mutate(trimmed)
                  }}
                >
                  <Input
                    aria-label={zh ? '新增医生工作偏好记忆' : 'Add clinician preference memory'}
                    onChange={event => setNewMemoryText(event.currentTarget.value)}
                    placeholder={zh ? '例如：门诊肺炎病例默认附注 CRB-65 评分，并把过敏史置顶提醒…' : 'e.g. Always include CRB-65 score for CAP and highlight allergies first…'}
                    value={newMemoryText}
                  />
                  <Button
                    disabled={createMemoryMutation.isPending || newMemoryText.trim().length === 0}
                    size="sm"
                    type="submit"
                  >
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '添加记忆' : 'Add'}</span>
                  </Button>
                </form>

                {memoryQuery.isError ? (
                  <Alert variant="destructive">
                    <CircleAlertIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '无法读取偏好记忆' : 'Failed to load memories'}</AlertTitle>
                    <AlertDescription>{zh ? '请稍后重试或检查后端连接。' : 'Please retry.'}</AlertDescription>
                  </Alert>
                ) : memories.length === 0 ? (
                  <div className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
                    {zh
                      ? '暂无已保存的医生工作偏好记忆。你可以在上方直接添加，或在对话中让助手提议偏好。'
                      : 'No saved clinician memories yet. Add one above or approve assistant proposals.'}
                  </div>
                ) : (
                  <div className="divide-y rounded-md border">
                    {memories.map(item => {
                      const approved = item.status === 'approved'
                      return (
                        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm" key={item.id}>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className={approved ? 'text-foreground' : 'text-muted-foreground line-through'}>
                                {item.content}
                              </span>
                              <Badge variant="outline">
                                {item.status === 'pending'
                                  ? (zh ? '待审批' : 'Pending')
                                  : approved
                                    ? (zh ? '已生效' : 'Approved')
                                    : (zh ? '已停用' : 'Disabled')}
                              </Badge>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Switch
                              aria-label={zh ? `启用记忆：${item.content.slice(0, 20)}` : 'Toggle memory'}
                              checked={approved}
                              onCheckedChange={checked =>
                                updateMemoryMutation.mutate({
                                  id: item.id,
                                  status: checked ? 'approved' : 'disabled',
                                })}
                            />
                            <Button
                              aria-label={zh ? `删除记忆：${item.content.slice(0, 20)}` : 'Delete memory'}
                              onClick={() => deleteMemoryMutation.mutate(item.id)}
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            >
                              <Trash2Icon aria-hidden="true" className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          ) : null}

          {tab === 'skills' ? (
            <div className="flex flex-col gap-4">
              {capabilitiesQuery.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '无法读取实时角色能力清单' : 'Failed to load capabilities'}</AlertTitle>
                  <AlertDescription>{zh ? '请检查服务端连接后重试。' : 'Please retry.'}</AlertDescription>
                </Alert>
              ) : capabilities === null ? (
                <Card>
                  <CardContent className="py-8 text-center text-xs text-muted-foreground">
                    {zh ? '正在从 /api/agents/capabilities 加载当前角色实时工具与权限矩阵…' : 'Loading live capabilities manifest…'}
                  </CardContent>
                </Card>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <Card>
                      <CardContent className="p-3">
                        <div className="text-[11px] text-muted-foreground">{zh ? '当前角色授权操作' : 'Role Operations'}</div>
                        <div className="mt-1 text-lg font-semibold tabular-nums">{capabilities.counts.totalRoleOperations}</div>
                      </CardContent>
                    </Card>
                    <Card>
                      <CardContent className="p-3">
                        <div className="text-[11px] text-muted-foreground">{zh ? '默认放行（只读/草稿）' : 'Default Allowed'}</div>
                        <div className="mt-1 text-lg font-semibold text-success tabular-nums">{capabilities.counts.defaultAllowedOperations}</div>
                      </CardContent>
                    </Card>
                    <Card>
                      <CardContent className="p-3">
                        <div className="text-[11px] text-muted-foreground">{zh ? '医生一键确认红线' : 'Approval Gated'}</div>
                        <div className="mt-1 text-lg font-semibold text-warning tabular-nums">{capabilities.counts.confirmationGatedOperations}</div>
                      </CardContent>
                    </Card>
                    <Card>
                      <CardContent className="p-3">
                        <div className="text-[11px] text-muted-foreground">{zh ? '硬黑名单隔离' : 'Hard Blacklist'}</div>
                        <div className="mt-1 text-lg font-semibold text-destructive tabular-nums">{capabilities.counts.blacklistedOperations}</div>
                      </CardContent>
                    </Card>
                  </div>

                  <Card>
                    <CardHeader>
                      <CardTitle className="text-sm">{zh ? '实时能力目录与权限策略' : 'Live Capability Events & Policy'}</CardTitle>
                      <CardDescription className="text-xs">
                        {zh ? capabilities.summaryZh : capabilities.summaryEn}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="p-0">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>{zh ? '能力域' : 'Capability'}</TableHead>
                            <TableHead>{zh ? '说明' : 'Description'}</TableHead>
                            <TableHead>{zh ? '代表工具' : 'Tools'}</TableHead>
                            <TableHead>{zh ? '边界' : 'Policy'}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {capabilities.events.map(event => (
                            <TableRow key={event.id}>
                              <TableCell className="font-medium text-xs">{zh ? event.titleZh : event.titleEn}</TableCell>
                              <TableCell className="text-xs text-muted-foreground">{zh ? event.descriptionZh : event.descriptionEn}</TableCell>
                              <TableCell className="font-mono text-[11px] text-muted-foreground">
                                {event.tools.slice(0, 3).join(', ')}{event.tools.length > 3 ? ` +${event.tools.length - 3}` : ''}
                              </TableCell>
                              <TableCell>
                                <Badge variant={event.permission === 'confirm' ? 'outline' : 'secondary'}>
                                  {event.permission === 'confirm'
                                    ? (zh ? '医生确认' : 'Confirm')
                                    : (
                                        <>
                                          <CheckIcon aria-hidden="true" className="size-3 text-success" />
                                          <span>{zh ? '默认放行' : 'Allowed'}</span>
                                        </>
                                      )}
                                </Badge>
                              </TableCell>
                            </TableRow>
                          ))}
                          <TableRow>
                            <TableCell className="font-medium text-xs">{zh ? '可视化小组件与产物工作区' : 'GenUI Widgets & Artifacts'}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {zh
                                ? '在无 Cookie、禁外网隔离沙箱中生成只读交互图表、病程时间轴与可版本追溯产物（按会话开关；门诊侧栏默认关闭以保持极速响应）。'
                                : 'Generates read-only charts, timelines, and versioned artifacts inside an opaque no-network sandbox (per-session switch; off by default in clinical drawer).'}
                            </TableCell>
                            <TableCell className="font-mono text-[11px] text-muted-foreground">
                              show_widget, create_artifact, update_artifact +2
                            </TableCell>
                            <TableCell>
                              <Badge variant="secondary">{zh ? '隔离只读 · 按需开启' : 'Sandboxed · On-Demand'}</Badge>
                            </TableCell>
                          </TableRow>
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2 text-sm">
                        <ShieldAlertIcon aria-hidden="true" className="size-4 text-destructive" />
                        <span>{zh ? '硬黑名单安全红线' : 'Hard Security Blacklist'}</span>
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {capabilities.blacklist.map(rule => (
                        <div className="rounded-md border bg-muted/30 p-3 text-xs" key={rule.id}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{zh ? rule.titleZh : rule.titleEn}</span>
                            <Badge className="font-mono text-[10px]" variant="destructive">{rule.pattern}</Badge>
                          </div>
                          <p className="mt-1 text-[11px] text-muted-foreground">
                            {zh ? rule.reasonZh : rule.reasonEn}
                          </p>
                        </div>
                      ))}
                    </CardContent>
                  </Card>
                </>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {/* In-Page Artifact Preview Overlay */}
      {previewArtifact !== null ? (
        <ArtifactPanel
          artifactId={previewArtifact.artifactId}
          initialVersionId={previewArtifact.versionId}
          layout="overlay"
          onClose={() => setPreviewArtifact(null)}
          onOpenInFullChat={(target) => {
            const matched = artifacts.find(a => a.artifactId === target.artifactId)
            setChatHandoff({
              sessionId: null,
              draft: null,
              presentationEnabled: true,
              scope: matched
                ? {
                    encounterId: matched.encounterId,
                    caseId: matched.caseId,
                    patientId: matched.patientId,
                  }
                : null,
              focusedArtifact: target,
            })
            setPreviewArtifact(null)
            onNavigate('/chat')
          }}
          onVersionSelected={setPreviewArtifact}
          zh={zh}
        />
      ) : null}
    </div>
  )
}
