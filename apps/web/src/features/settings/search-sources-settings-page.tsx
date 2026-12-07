import type { SessionContext } from '@clinmesh/contracts/his'
import type { WebhookTemplate } from '@clinmesh/contracts/automation'
import type { RetrievalProviderId, SearchSourceProviderSetting } from '@clinmesh/contracts/retrieval'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Separator } from '@clinmesh/ui/components/separator'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WifiIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  createWebhookChannel,
  deleteWebhookChannel,
  getWorkspacePolicyMode,
  listSearchSourceProviders,
  listWebhookChannels,
  probeSearchSourceProvider,
  rebuildRetrievalIndex,
  testWebhookChannel,
  updateSearchSourceProvider,
  updateWorkspacePolicyMode,
} from '../../shell/retrieval-automation-api.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface SearchSourcesSettingsPageProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}

const GROUP_META: readonly {
  readonly id: SearchSourceProviderSetting['group']
  readonly titleZh: string
  readonly titleEn: string
  readonly descZh: string
  readonly descEn: string
}[] = [
  {
    id: 'local',
    titleZh: '本院与个人知识库',
    titleEn: 'Local Guidelines & Personal Library',
    descZh: '离线权威临床指南与已收藏文献，毫秒级响应，无需联网。',
    descEn: 'Offline clinical guidelines and retained literature with millisecond response.',
  },
  {
    id: 'academic',
    titleZh: '国际医学期刊与学术文献',
    titleEn: 'Medical Journals & Academic Databases',
    descZh: '按场景自由开关 PubMed、Europe PMC、Crossref、OpenAlex 与临床试验注册库。',
    descEn: 'Toggle academic literature and clinical trial registries by clinical or research scenario.',
  },
  {
    id: 'clinical-open',
    titleZh: '免费药品说明书与患者科普',
    titleEn: 'Open Drug Labels & Patient Education',
    descZh: '官方免费开放接口，问答引用时自动明确标注来源国家与法域差异。',
    descEn: 'Public-domain open clinical APIs with clear jurisdiction badges on every citation.',
  },
  {
    id: 'subscription',
    titleZh: '期刊与学会 RSS 订阅',
    titleEn: 'Journal & Society RSS Feeds',
    descZh: '支持标准 RSS 2.0 / Atom / JSON Feed，自动增量去重。',
    descEn: 'Standard RSS/Atom/JSON Feed subscriptions with deduplication.',
  },
  {
    id: 'external',
    titleZh: '个人工具与扩展连接（可选）',
    titleEn: 'Optional Personal & Web Connectors',
    descZh: '按需连接本机 Zotero 文献库或公开医学网页正文提取。',
    descEn: 'Optional local Zotero desktop library or clean webpage reader.',
  },
]

export function SearchSourcesSettingsPage({
  locale,
  session,
}: SearchSourcesSettingsPageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId
  const isAdmin = session.actor.roleCode === 'administrator'

  const [expandedKeyProvider, setExpandedKeyProvider] = useState<RetrievalProviderId | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [mailtoDraft, setMailtoDraft] = useState('')
  const [probeMessageById, setProbeMessageById] = useState<Record<string, { ok: boolean; message: string }>>({})
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const [whName, setWhName] = useState('')
  const [whTemplate, setWhTemplate] = useState<WebhookTemplate>('feishu')
  const [whUrl, setWhUrl] = useState('')

  const providersQuery = useQuery({
    queryKey: ['retrieval-providers', workspaceId],
    queryFn: ({ signal }) => listSearchSourceProviders(signal),
  })

  const webhooksQuery = useQuery({
    queryKey: ['automation-webhooks', workspaceId],
    queryFn: ({ signal }) => listWebhookChannels(signal),
  })

  const policyQuery = useQuery({
    queryKey: ['workspace-policy-mode', workspaceId],
    queryFn: ({ signal }) => getWorkspacePolicyMode(signal),
    retry: false,
  })

  const updateProviderMutation = useMutation({
    mutationFn: (vars: {
      providerId: RetrievalProviderId
      patch: Parameters<typeof updateSearchSourceProvider>[1]
    }) => updateSearchSourceProvider(vars.providerId, vars.patch),
    onSuccess: () => {
      setFeedback({ ok: true, text: zh ? '检索源配置已保存。' : 'Search source saved.' })
      setApiKeyDraft('')
      setExpandedKeyProvider(null)
      void queryClient.invalidateQueries({ queryKey: ['retrieval-providers', workspaceId] })
    },
    onError: (error) => {
      setFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) })
    },
  })

  const probeMutation = useMutation({
    mutationFn: (providerId: RetrievalProviderId) => probeSearchSourceProvider(providerId),
    onSuccess: (res) => {
      setProbeMessageById(prev => ({ ...prev, [res.providerId]: { ok: res.ok, message: `${res.message} (${res.latencyMs}ms)` } }))
    },
  })

  const rebuildIndexMutation = useMutation({
    mutationFn: () => rebuildRetrievalIndex(),
    onSuccess: (res) => {
      setFeedback({ ok: true, text: zh ? `本地全文索引已重建，共收录 ${res.indexedCount} 条文献。` : `Rebuilt index with ${res.indexedCount} items.` })
      void queryClient.invalidateQueries({ queryKey: ['retrieval-providers', workspaceId] })
    },
  })

  const createWebhookMutation = useMutation({
    mutationFn: () => createWebhookChannel({
      name: whName.trim(),
      template: whTemplate,
      url: whUrl.trim(),
      enabled: true,
    }),
    onSuccess: () => {
      setWhName('')
      setWhUrl('')
      setFeedback({ ok: true, text: zh ? '外部推送通道已添加（密钥 URL 仅安全保存在本机）。' : 'Webhook channel added.' })
      void queryClient.invalidateQueries({ queryKey: ['automation-webhooks', workspaceId] })
    },
    onError: (error) => {
      setFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) })
    },
  })

  const deleteWebhookMutation = useMutation({
    mutationFn: (id: string) => deleteWebhookChannel(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['automation-webhooks', workspaceId] })
    },
  })

  const testWebhookMutation = useMutation({
    mutationFn: (id: string) => testWebhookChannel(id),
    onSuccess: (res) => {
      setFeedback({ ok: res.ok, text: res.message })
      void queryClient.invalidateQueries({ queryKey: ['automation-webhooks', workspaceId] })
    },
  })

  const policyMutation = useMutation({
    mutationFn: (mode: 'advisory' | 'strict') => updateWorkspacePolicyMode(mode),
    onSuccess: (res) => {
      setFeedback({
        ok: true,
        text: zh
          ? `合规策略已切换为 ${res.enforcementMode === 'strict' ? '严格商业合规模式 (Strict)' : '本地研究提醒模式 (Advisory)'}。`
          : `Policy enforcement mode updated to ${res.enforcementMode}.`,
      })
      void queryClient.invalidateQueries({ queryKey: ['workspace-policy-mode', workspaceId] })
    },
    onError: (error) => {
      setFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) })
    },
  })

  const providers = providersQuery.data?.providers ?? []
  const diagnostics = providersQuery.data?.diagnostics
  const webhooks = webhooksQuery.data?.webhooks ?? []
  const policyMode = policyQuery.data?.enforcementMode ?? 'advisory'
  const clinicalEnabledCount = providers.filter(p => p.enabled && p.scenarios.clinical).length
  const researchEnabledCount = providers.filter(p => p.enabled && p.scenarios.research).length

  const formatWebhookTemplate = (tpl: string): string => {
    if (!zh) return tpl
    if (tpl === 'feishu') return '飞书机器人'
    if (tpl === 'wecom') return '企业微信'
    if (tpl === 'generic-json') return '通用 JSON'
    return tpl
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-6" data-testid="search-sources-settings-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-xl font-semibold tracking-tight">
            {zh ? '搜索与知识源管理' : 'Search & Knowledge Sources'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {zh
              ? '已默认预置免费权威医学知识源，可按需开关门诊问答与科研检索范围；公开检索会自动剥离患者隐私。'
              : 'Free authoritative medical knowledge sources are pre-enabled out of the box; adjust clinical and research scope anytime.'}
          </p>
        </div>
        {providers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="secondary">
              {zh ? `门诊问答已启用 ${clinicalEnabledCount} 项` : `Clinical: ${clinicalEnabledCount}`}
            </Badge>
            <Badge variant="outline">
              {zh ? `科研检索已启用 ${researchEnabledCount} 项` : `Research: ${researchEnabledCount}`}
            </Badge>
          </div>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.ok ? 'default' : 'destructive'}>
          <CheckCircle2Icon className="size-4" />
          <AlertTitle>{feedback.ok ? (zh ? '已更新' : 'Updated') : (zh ? '操作提示' : 'Notice')}</AlertTitle>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      {GROUP_META.map((group) => {
        const items = providers.filter(p => p.group === group.id)
        if (items.length === 0) return null
        return (
          <Card key={group.id}>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{zh ? group.titleZh : group.titleEn}</CardTitle>
              <CardDescription>{zh ? group.descZh : group.descEn}</CardDescription>
            </CardHeader>
            <CardContent className="divide-y divide-border pt-0">
              {items.map((provider) => {
                const probe = probeMessageById[provider.providerId]
                const isKeyOpen = expandedKeyProvider === provider.providerId
                return (
                  <div className="flex flex-col gap-3 py-3.5 first:pt-1 last:pb-1" data-testid={`provider-row-${provider.providerId}`} key={provider.providerId}>
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">
                            {zh ? provider.nameZh : provider.nameEn}
                          </span>
                          <Badge variant="outline">{provider.jurisdiction}</Badge>
                          {provider.hasApiKey ? (
                            <Badge variant="secondary">{zh ? '已配 Key' : 'Key set'}</Badge>
                          ) : null}
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {zh
                            ? provider.descriptionZh
                            : `${provider.nameEn} · ${provider.jurisdiction} (${provider.defaultLicense})`}
                        </p>
                        {probe ? (
                          <p className={`text-xs ${probe.ok ? 'text-success' : 'text-destructive'}`}>
                            {probe.message}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-4">
                        <div className="flex items-center gap-2">
                          <Label className="text-xs text-muted-foreground" htmlFor={`clin-${provider.providerId}`}>
                            {zh ? '门诊问答' : 'Clinical'}
                          </Label>
                          <Switch
                            checked={provider.enabled && provider.scenarios.clinical}
                            id={`clin-${provider.providerId}`}
                            onCheckedChange={checked =>
                              updateProviderMutation.mutate({
                                providerId: provider.providerId,
                                patch: {
                                  enabled: checked ? true : (provider.scenarios.research || provider.scenarios.subscribe),
                                  scenarios: { clinical: checked },
                                },
                              })}
                          />
                        </div>

                        <div className="flex items-center gap-2">
                          <Label className="text-xs text-muted-foreground" htmlFor={`res-${provider.providerId}`}>
                            {zh ? '科研检索' : 'Research'}
                          </Label>
                          <Switch
                            checked={provider.enabled && provider.scenarios.research}
                            id={`res-${provider.providerId}`}
                            onCheckedChange={checked =>
                              updateProviderMutation.mutate({
                                providerId: provider.providerId,
                                patch: {
                                  enabled: checked ? true : (provider.scenarios.clinical || provider.scenarios.subscribe),
                                  scenarios: { research: checked },
                                },
                              })}
                          />
                        </div>

                        <div className="flex items-center gap-1">
                          {['pubmed', 'crossref', 'unpaywall', 'firecrawl', 'zotero-local'].includes(provider.providerId) ? (
                            <Button
                              onClick={() => {
                                setExpandedKeyProvider(isKeyOpen ? null : provider.providerId)
                                setMailtoDraft(provider.mailto ?? '')
                                setApiKeyDraft('')
                              }}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              <KeyRoundIcon aria-hidden="true" className="size-3.5" />
                              <span className="ml-1">{zh ? '配置' : 'Config'}</span>
                            </Button>
                          ) : null}
                          <Button
                            disabled={probeMutation.isPending}
                            onClick={() => probeMutation.mutate(provider.providerId)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            <WifiIcon aria-hidden="true" className="size-3" />
                            <span className="ml-1">{zh ? '测试' : 'Test'}</span>
                          </Button>
                        </div>
                      </div>
                    </div>

                    {isKeyOpen ? (
                      <div className="grid gap-3 rounded-md border bg-muted/30 p-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor={`key-${provider.providerId}`}>
                            {zh ? 'API Key（仅加密保存在本机凭据库，不入库不回传）' : 'API Key (stored safely in local credentials only)'}
                          </Label>
                          <Input
                            data-agent-secret="true"
                            id={`key-${provider.providerId}`}
                            onChange={e => setApiKeyDraft(e.target.value)}
                            placeholder={provider.hasApiKey ? (zh ? '留空保持不变，输入新值覆盖' : 'Leave blank to keep existing') : 'sk-...'}
                            type="password"
                            value={apiKeyDraft}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor={`mailto-${provider.providerId}`}>
                            {zh ? '礼貌池联系邮箱（可选，提升 Crossref / Unpaywall 速率）' : 'Polite Pool Email (Optional)'}
                          </Label>
                          <Input
                            id={`mailto-${provider.providerId}`}
                            onChange={e => setMailtoDraft(e.target.value)}
                            placeholder="doctor@hospital.org"
                            type="email"
                            value={mailtoDraft}
                          />
                        </div>
                        <div className="flex justify-end gap-2 sm:col-span-2">
                          <Button onClick={() => setExpandedKeyProvider(null)} size="xs" type="button" variant="ghost">
                            {zh ? '取消' : 'Cancel'}
                          </Button>
                          <Button
                            disabled={updateProviderMutation.isPending}
                            onClick={() =>
                              updateProviderMutation.mutate({
                                providerId: provider.providerId,
                                patch: {
                                  ...(apiKeyDraft.trim().length > 0 ? { apiKey: apiKeyDraft.trim() } : {}),
                                  ...(mailtoDraft.trim().length > 0 ? { mailto: mailtoDraft.trim() } : {}),
                                },
                              })}
                            size="xs"
                            type="button"
                          >
                            {zh ? '保存配置' : 'Save'}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </CardContent>
          </Card>
        )
      })}

      {/* External Push Webhooks */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{zh ? '外部消息推送通道（飞书 / 企业微信 / ntfy / Webhook）' : 'External Push Channels (Webhook)'}</CardTitle>
          <CardDescription>
            {zh
              ? '将每日医学前沿简报、撤稿预警或待确认事项同步推送到常用办公软件；Webhook 密钥 URL 仅安全保存在本机。'
              : 'Deliver daily digests, retraction alerts, and approval requests to Feishu, WeCom, ntfy, or custom HTTPS webhooks.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-4">
            <Input
              onChange={e => setWhName(e.target.value)}
              placeholder={zh ? '通道名称（如：飞书神经科群）' : 'Channel name'}
              value={whName}
            />
            <Select onValueChange={v => setWhTemplate(v as WebhookTemplate)} value={whTemplate}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="feishu">{zh ? '飞书机器人' : 'Feishu Bot'}</SelectItem>
                <SelectItem value="wecom">{zh ? '企业微信机器人' : 'WeCom Bot'}</SelectItem>
                <SelectItem value="ntfy">ntfy.sh</SelectItem>
                <SelectItem value="generic-json">{zh ? '通用 JSON Webhook' : 'Generic JSON'}</SelectItem>
              </SelectContent>
            </Select>
            <Input
              className="sm:col-span-2"
              data-agent-secret="true"
              onChange={e => setWhUrl(e.target.value)}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              type="url"
              value={whUrl}
            />
          </div>
          <div className="flex justify-end">
            <Button
              disabled={createWebhookMutation.isPending || whName.trim().length === 0 || whUrl.trim().length === 0}
              onClick={() => createWebhookMutation.mutate()}
              size="sm"
              type="button"
            >
              <SendIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              {zh ? '添加推送通道' : 'Add Webhook'}
            </Button>
          </div>

          {webhooks.length > 0 ? (
            <div className="divide-y divide-border rounded-md border">
              {webhooks.map(wh => (
                <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5" key={wh.id}>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">{wh.name}</span>
                      <Badge variant="outline">{formatWebhookTemplate(wh.template)}</Badge>
                      {wh.lastDeliveryStatus === 'ok' ? (
                        <Badge variant="secondary">{zh ? '推送正常' : 'OK'}</Badge>
                      ) : wh.lastDeliveryStatus === 'error' ? (
                        <Badge variant="destructive">{zh ? '上次失败' : 'Error'}</Badge>
                      ) : null}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{wh.urlMasked}</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      disabled={testWebhookMutation.isPending}
                      onClick={() => testWebhookMutation.mutate(wh.id)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {zh ? '发送测试' : 'Test'}
                    </Button>
                    <Button
                      aria-label={zh ? `删除 ${wh.name}` : `Delete ${wh.name}`}
                      data-agent-confirm="true"
                      onClick={() => deleteWebhookMutation.mutate(wh.id)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2Icon aria-hidden="true" className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Collapsible Admin Compliance & Search Index Diagnostics (hidden from normal clinical workflow) */}
      <Collapsible>
        <Card>
          <CardHeader className="py-3">
            <CollapsibleTrigger className="flex w-full items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheckIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                <span className="text-sm font-medium">
                  {zh ? '管理员合规策略与本地索引维护（默认折叠）' : 'Admin Compliance & Index Diagnostics'}
                </span>
              </div>
              <ChevronDownIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            </CollapsibleTrigger>
          </CardHeader>
          <CollapsiblePanel>
            <Separator />
            <CardContent className="space-y-4 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-sm font-medium">{zh ? '内容版权与许可门禁模式（ContentRights）' : 'ContentRights Enforcement Mode'}</p>
                  <p className="text-xs text-muted-foreground">
                    {policyMode === 'strict'
                      ? (zh ? '当前为严格商业部署模式：拦截未知许可或非商用全文留存与 AI 索引。' : 'Strict commercial mode: blocks unknown or non-commercial full-text retention.')
                      : (zh ? '当前为本地研究提醒模式（默认）：允许离线指南与文献留存并在摘要中附带许可提示。' : 'Advisory mode (default): allows local study retention with explicit license notices.')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    disabled={!isAdmin || policyMutation.isPending}
                    onClick={() => policyMutation.mutate('advisory')}
                    size="xs"
                    type="button"
                    variant={policyMode === 'advisory' ? 'default' : 'outline'}
                  >
                    {zh ? '本地研究 (Advisory)' : 'Advisory'}
                  </Button>
                  <Button
                    data-agent-confirm="true"
                    disabled={!isAdmin || policyMutation.isPending}
                    onClick={() => policyMutation.mutate('strict')}
                    size="xs"
                    type="button"
                    variant={policyMode === 'strict' ? 'default' : 'outline'}
                  >
                    {zh ? '严格商用 (Strict)' : 'Strict'}
                  </Button>
                </div>
              </div>

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-0.5 text-xs text-muted-foreground">
                  <p className="text-sm font-medium text-foreground">{zh ? '本地全文检索索引状态' : 'Local Search Index Status'}</p>
                  <p>
                    {zh
                      ? `引擎：${diagnostics?.engineName ?? 'sqlite-fts5'} · 已索引全文文献：${diagnostics?.indexedDocumentCount ?? 0} 篇 · 缓存命中：L1 ${diagnostics?.cacheStats.l1Hits ?? 0} / L2 ${diagnostics?.cacheStats.l2Hits ?? 0}`
                      : `Engine: ${diagnostics?.engineName ?? 'sqlite-fts5'} · Indexed: ${diagnostics?.indexedDocumentCount ?? 0}`}
                  </p>
                </div>
                <Button
                  disabled={rebuildIndexMutation.isPending}
                  onClick={() => rebuildIndexMutation.mutate()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RefreshCwIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  {zh ? '重建本地全文索引' : 'Rebuild Index'}
                </Button>
              </div>
            </CardContent>
          </CollapsiblePanel>
        </Card>
      </Collapsible>
    </div>
  )
}
