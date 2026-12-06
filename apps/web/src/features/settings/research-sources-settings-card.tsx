import type { SessionContext } from '@clinmesh/contracts/his'
import type { UpdateResearchSourceConfigRequest } from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpenIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  getResearchSourceConfig,
  updateResearchSourceConfig,
} from '../research/index.ts'

export function ResearchSourcesSettingsCard({
  locale,
  session,
}: {
  locale: WorkspaceLocale
  session?: SessionContext | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session?.actor.workspaceId ?? 'default'
  const isAdmin = session === undefined || session.actor.roleCode === 'administrator'

  const [pubmedEnabled, setPubmedEnabled] = useState(true)
  const [pubmedEmail, setPubmedEmail] = useState('')
  const [pubmedApiKey, setPubmedApiKey] = useState('')
  const [clearPubmedKey, setClearPubmedKey] = useState(false)
  const [showPubmedKey, setShowPubmedKey] = useState(false)

  const [europePmcEnabled, setEuropePmcEnabled] = useState(true)
  const [preferFullTextXml, setPreferFullTextXml] = useState(true)
  const [openalexEnabled, setOpenalexEnabled] = useState(true)
  const [openalexMailto, setOpenalexMailto] = useState('')
  const [clinicalTrialsEnabled, setClinicalTrialsEnabled] = useState(true)
  const [preprintsEnabled, setPreprintsEnabled] = useState(true)
  const [zoteroEnabled, setZoteroEnabled] = useState(false)
  const [zoteroBaseUrl, setZoteroBaseUrl] = useState('http://127.0.0.1:23119')

  const [firecrawlEnabled, setFirecrawlEnabled] = useState(false)
  const [firecrawlBaseUrl, setFirecrawlBaseUrl] = useState('http://127.0.0.1:3002')
  const [firecrawlDomains, setFirecrawlDomains] = useState('')
  const [firecrawlApiKey, setFirecrawlApiKey] = useState('')
  const [clearFirecrawlKey, setClearFirecrawlKey] = useState(false)
  const [showFirecrawlKey, setShowFirecrawlKey] = useState(false)

  const [savedNotice, setSavedNotice] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const configQuery = useQuery({
    queryKey: ['research-source-config', workspaceId],
    queryFn: ({ signal }) => getResearchSourceConfig(signal),
    staleTime: 60_000,
    retry: false,
  })

  const config = configQuery.data

  useEffect(() => {
    if (!config) return
    setPubmedEnabled(config.pubmed.enabled)
    setPubmedEmail(config.pubmed.email ?? '')
    setEuropePmcEnabled(config.europePmc.enabled)
    setPreferFullTextXml(config.europePmc.preferFullTextXml)
    setOpenalexEnabled(config.openalex.enabled)
    setOpenalexMailto(config.openalex.mailto ?? '')
    setClinicalTrialsEnabled(config.clinicalTrials.enabled)
    setPreprintsEnabled(config.preprints.enabled)
    setZoteroEnabled(config.zoteroLocal.enabled)
    setZoteroBaseUrl(config.zoteroLocal.baseUrl)
    setFirecrawlEnabled(config.firecrawl.enabled)
    setFirecrawlBaseUrl(config.firecrawl.baseUrl ?? 'http://127.0.0.1:3002')
    setFirecrawlDomains(config.firecrawl.allowedDomains.join(', '))
    setPubmedApiKey('')
    setClearPubmedKey(false)
    setFirecrawlApiKey('')
    setClearFirecrawlKey(false)
  }, [config])

  const saveMutation = useMutation({
    mutationFn: (input: UpdateResearchSourceConfigRequest) => updateResearchSourceConfig(input),
    onSuccess: (updated) => {
      setSaveError(null)
      setSavedNotice(true)
      setPubmedApiKey('')
      setClearPubmedKey(false)
      setFirecrawlApiKey('')
      setClearFirecrawlKey(false)
      queryClient.setQueryData(['research-source-config', workspaceId], updated)
    },
    onError: (error) => {
      setSavedNotice(false)
      setSaveError(error instanceof Error ? error.message : String(error))
    },
  })

  const handleSave = () => {
    setSavedNotice(false)
    setSaveError(null)
    const allowedDomains = firecrawlDomains
      .split(/[,;\n]/)
      .map(s => s.trim())
      .filter(Boolean)

    const nextPubmedKey = clearPubmedKey
      ? null
      : (pubmedApiKey.trim().length > 0 ? pubmedApiKey.trim() : undefined)
    const nextFirecrawlKey = clearFirecrawlKey
      ? null
      : (firecrawlApiKey.trim().length > 0 ? firecrawlApiKey.trim() : undefined)

    saveMutation.mutate({
      pubmed: {
        enabled: pubmedEnabled,
        email: pubmedEmail.trim() || null,
        ...(nextPubmedKey !== undefined ? { apiKey: nextPubmedKey } : {}),
      },
      europePmc: {
        enabled: europePmcEnabled,
        preferFullTextXml,
      },
      openalex: {
        enabled: openalexEnabled,
        mailto: openalexMailto.trim() || null,
      },
      clinicalTrials: {
        enabled: clinicalTrialsEnabled,
      },
      preprints: {
        enabled: preprintsEnabled,
      },
      zoteroLocal: {
        enabled: zoteroEnabled,
        baseUrl: zoteroBaseUrl.trim() || 'http://127.0.0.1:23119',
      },
      firecrawl: {
        enabled: firecrawlEnabled,
        baseUrl: firecrawlBaseUrl.trim() || null,
        allowedDomains,
        ...(nextFirecrawlKey !== undefined ? { apiKey: nextFirecrawlKey } : {}),
      },
    })
  }

  return (
    <WorkspaceCard
      title={(
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5" id="settings-research-sources-heading">
            <BookOpenIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '科研学术 API 与 Firecrawl 采集器' : 'Research Academic APIs & Firecrawl'}</span>
          </h2>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={config?.pubmed.hasApiKey ? 'secondary' : 'outline'}>
              <ShieldCheckIcon aria-hidden="true" className="size-3" />
              <span>
                {config?.pubmed.hasApiKey
                  ? (zh ? 'NCBI Key 已就绪' : 'NCBI Key active')
                  : (zh ? '学术 API 免费模式' : 'Free academic APIs')}
              </span>
            </Badge>
            <Badge variant={config?.firecrawl.enabled ? 'secondary' : 'outline'}>
              <GlobeIcon aria-hidden="true" className="size-3" />
              <span>
                {config?.firecrawl.enabled
                  ? (zh ? 'Firecrawl 已启用' : 'Firecrawl ON')
                  : (zh ? 'Firecrawl 未启用' : 'Firecrawl OFF')}
              </span>
            </Badge>
          </div>
        </div>
      )}
    >
      <div className="flex flex-col gap-4" data-testid="research-sources-settings-card">
        <p className="text-xs text-muted-foreground">
          {zh
            ? '内置 PubMed、Europe PMC（OA JATS XML）、OpenAlex、ClinicalTrials.gov 与预印本免费官方接口；可选纯 HTTP 对接 Firecrawl Local 或受信任 HTTPS 采集服务。API 密钥由管理员写入本机受保护 0600 密钥文件或服务端环境变量，绝不落盘 Operational SQLite 或明文回传。'
            : 'Built-in free official APIs for PubMed, Europe PMC (OA JATS XML), OpenAlex, ClinicalTrials.gov, and preprints, plus an optional pure-HTTP Firecrawl adapter. Admin-configured API keys are stored in a protected 0600 local file or env and never persisted in SQLite or returned raw.'}
        </p>

        {!isAdmin ? (
          <Alert>
            <AlertTitle>{zh ? '仅管理员可保存修改' : 'Administrator Role Required'}</AlertTitle>
            <AlertDescription className="text-xs">
              {zh
                ? '当前岗位仅可查看科研数据源状态；修改连接器配置或轮换 NCBI / Firecrawl API 密钥请切换至管理员岗位。'
                : 'Current role has read-only access here. Switch to administrator to update connectors or rotate API keys.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Academic APIs Section */}
        <FieldSet className="rounded-md border p-3">
          <FieldLegend className="mb-2 text-sm">
            {zh ? '开放学术 API 与文献库连接器' : 'Open Academic APIs & Library Connectors'}
          </FieldLegend>
          <FieldGroup className="gap-3">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-pubmed-switch">PubMed E-utilities</FieldLabel>
                <Switch
                  aria-label={zh ? '启用 PubMed E-utilities' : 'Enable PubMed E-utilities'}
                  checked={pubmedEnabled}
                  id="settings-research-pubmed-switch"
                  onCheckedChange={setPubmedEnabled}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-epmc-switch">Europe PMC (OA JATS XML)</FieldLabel>
                <Switch
                  aria-label={zh ? '启用 Europe PMC' : 'Enable Europe PMC'}
                  checked={europePmcEnabled}
                  id="settings-research-epmc-switch"
                  onCheckedChange={setEuropePmcEnabled}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-epmc-jats-switch">
                  {zh ? 'Europe PMC 优先提取 JATS XML' : 'Europe PMC Prefer JATS XML'}
                </FieldLabel>
                <Switch
                  aria-label={zh ? 'Europe PMC 优先提取 JATS XML 全文' : 'Prefer Europe PMC JATS XML full text'}
                  checked={preferFullTextXml}
                  disabled={!europePmcEnabled}
                  id="settings-research-epmc-jats-switch"
                  onCheckedChange={setPreferFullTextXml}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-openalex-switch">OpenAlex</FieldLabel>
                <Switch
                  aria-label={zh ? '启用 OpenAlex' : 'Enable OpenAlex'}
                  checked={openalexEnabled}
                  id="settings-research-openalex-switch"
                  onCheckedChange={setOpenalexEnabled}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-ct-switch">ClinicalTrials.gov v2</FieldLabel>
                <Switch
                  aria-label={zh ? '启用 ClinicalTrials.gov' : 'Enable ClinicalTrials.gov'}
                  checked={clinicalTrialsEnabled}
                  id="settings-research-ct-switch"
                  onCheckedChange={setClinicalTrialsEnabled}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <FieldLabel htmlFor="settings-research-preprints-switch">
                  {zh ? '预印本（arXiv / bioRxiv / medRxiv）' : 'Preprints (arXiv / bioRxiv / medRxiv)'}
                </FieldLabel>
                <Switch
                  aria-label={zh ? '启用预印本检索' : 'Enable Preprints'}
                  checked={preprintsEnabled}
                  id="settings-research-preprints-switch"
                  onCheckedChange={setPreprintsEnabled}
                />
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="settings-research-pubmed-email">
                  {zh ? 'NCBI 礼貌协议邮箱（可选）' : 'NCBI Polite Email (Optional)'}
                </FieldLabel>
                <Input
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  id="settings-research-pubmed-email"
                  onChange={e => setPubmedEmail(e.currentTarget.value)}
                  placeholder="research@hospital.example"
                  spellCheck={false}
                  type="email"
                  value={pubmedEmail}
                />
              </Field>

              <Field>
                <FieldLabel htmlFor="settings-research-openalex-mailto">
                  {zh ? 'OpenAlex Mailto 邮箱（可选）' : 'OpenAlex Mailto (Optional)'}
                </FieldLabel>
                <Input
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  id="settings-research-openalex-mailto"
                  onChange={e => setOpenalexMailto(e.currentTarget.value)}
                  placeholder="research@hospital.example"
                  spellCheck={false}
                  type="email"
                  value={openalexMailto}
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="settings-research-pubmed-apikey">
                {zh ? 'NCBI API Key（可选，只写受保护存储）' : 'NCBI API Key (Optional, Write-Only Protected Store)'}
              </FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  className="flex-1"
                  data-agent-secret=""
                  data-testid="settings-pubmed-apikey-input"
                  disabled={clearPubmedKey}
                  id="settings-research-pubmed-apikey"
                  onChange={e => setPubmedApiKey(e.currentTarget.value)}
                  placeholder={
                    clearPubmedKey
                      ? (zh ? '保存后将清除已存本机 NCBI Key' : 'Stored local NCBI key will be cleared on save')
                      : config?.pubmed.hasApiKey
                        ? (zh ? '已配置 NCBI Key（留空保持不变，输入新值可覆盖）' : 'NCBI key configured (leave blank to keep)')
                        : (zh ? '留空按 3 req/s 免费模式运行，填写 Key 可提速至 10 req/s' : 'Optional NCBI key for 10 req/s rate limit')
                  }
                  spellCheck={false}
                  type={showPubmedKey ? 'text' : 'password'}
                  value={pubmedApiKey}
                />
                <Button
                  aria-label={showPubmedKey ? (zh ? '隐藏科研 NCBI API Key' : 'Hide NCBI API key') : (zh ? '显示科研 NCBI API Key' : 'Show NCBI API key')}
                  aria-pressed={showPubmedKey}
                  onClick={() => setShowPubmedKey(prev => !prev)}
                  size="icon"
                  type="button"
                  variant="outline"
                >
                  {showPubmedKey ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                </Button>
                {config?.pubmed.hasApiKey ? (
                  <Button
                    aria-label={zh ? '清除科研 NCBI API Key' : 'Clear saved NCBI API key'}
                    aria-pressed={clearPubmedKey}
                    onClick={() => {
                      setClearPubmedKey(prev => !prev)
                      setPubmedApiKey('')
                    }}
                    size="icon"
                    type="button"
                    variant={clearPubmedKey ? 'destructive' : 'outline'}
                  >
                    <Trash2Icon aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
              <FieldDescription>
                {zh
                  ? '密钥仅保存在服务端受保护的 0600 本机密钥文件（runtimeDataDir/research-secrets.json），不写入 SQLite。'
                  : 'Stored only in the server protected 0600 local secrets file (runtimeDataDir/research-secrets.json), never in SQLite.'}
              </FieldDescription>
            </Field>

            <div className="flex flex-col gap-2 rounded-md border bg-muted/10 p-3">
              <div className="flex items-center justify-between gap-3">
                <FieldLabel htmlFor="settings-research-zotero-switch">
                  {zh ? 'Zotero Local API（仅本机回环）' : 'Zotero Local API (Loopback Only)'}
                </FieldLabel>
                <Switch
                  aria-label={zh ? '启用 Zotero Local API' : 'Enable Zotero Local API'}
                  checked={zoteroEnabled}
                  id="settings-research-zotero-switch"
                  onCheckedChange={setZoteroEnabled}
                />
              </div>
              <Field>
                <FieldLabel htmlFor="settings-research-zotero-url">
                  {zh ? 'Zotero Local 端点地址' : 'Zotero Local Base URL'}
                </FieldLabel>
                <Input
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  disabled={!zoteroEnabled}
                  id="settings-research-zotero-url"
                  onChange={e => setZoteroBaseUrl(e.currentTarget.value)}
                  placeholder="http://127.0.0.1:23119"
                  spellCheck={false}
                  type="url"
                  value={zoteroBaseUrl}
                />
              </Field>
            </div>
          </FieldGroup>
        </FieldSet>

        {/* Optional Firecrawl HTTP Adapter Section */}
        <FieldSet className="rounded-md border p-3">
          <div className="mb-2 flex items-center justify-between gap-3">
            <FieldLegend className="mb-0 text-sm">
              {zh ? 'Firecrawl HTTP 网页采集器（可选外接）' : 'Firecrawl HTTP Web Adapter (Optional)'}
            </FieldLegend>
            <Switch
              aria-label={zh ? '启用 Firecrawl HTTP 采集器' : 'Enable Firecrawl HTTP Adapter'}
              checked={firecrawlEnabled}
              id="settings-research-firecrawl-switch"
              onCheckedChange={setFirecrawlEnabled}
            />
          </div>
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor="settings-research-firecrawl-url">
                {zh ? 'Firecrawl 端点地址（Base URL）' : 'Firecrawl Base URL'}
              </FieldLabel>
              <Input
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                id="settings-research-firecrawl-url"
                onChange={e => setFirecrawlBaseUrl(e.currentTarget.value)}
                placeholder="http://127.0.0.1:3002"
                spellCheck={false}
                type="url"
                value={firecrawlBaseUrl}
              />
              <FieldDescription>
                {zh
                  ? '仅允许本机回环（如 http://127.0.0.1:3002）或公网 HTTPS 端点；禁止私网 IP 与内嵌凭据。'
                  : 'Allows only explicit loopback (e.g. http://127.0.0.1:3002) or public HTTPS hosts; rejects private IPs and embedded credentials.'}
              </FieldDescription>
            </Field>

            <Field>
              <FieldLabel htmlFor="settings-research-firecrawl-domains">
                {zh ? '允许采集的域名白名单（逗号分隔）' : 'Allowed Scrape Domains (Comma-Separated)'}
              </FieldLabel>
              <Input
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                id="settings-research-firecrawl-domains"
                onChange={e => setFirecrawlDomains(e.currentTarget.value)}
                placeholder="who.int, nice.org.uk, fda.gov"
                spellCheck={false}
                value={firecrawlDomains}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="settings-research-firecrawl-apikey">
                {zh ? 'Firecrawl API Key（可选，只写受保护存储）' : 'Firecrawl API Key (Optional, Write-Only Protected Store)'}
              </FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  className="flex-1"
                  data-agent-secret=""
                  data-testid="settings-firecrawl-apikey-input"
                  disabled={clearFirecrawlKey}
                  id="settings-research-firecrawl-apikey"
                  onChange={e => setFirecrawlApiKey(e.currentTarget.value)}
                  placeholder={
                    clearFirecrawlKey
                      ? (zh ? '保存后将清除已存本机 Firecrawl Key' : 'Stored local Firecrawl key will be cleared on save')
                      : config?.firecrawl.hasApiKey
                        ? (zh ? '已配置 Firecrawl Key（留空保持不变，输入新值可覆盖）' : 'Firecrawl key configured (leave blank to keep)')
                        : (zh ? '本地无密钥模式可留空；密钥仅发送至官方/回环或管理员显式信任的端点' : 'Leave empty for keyless local Firecrawl')
                  }
                  spellCheck={false}
                  type={showFirecrawlKey ? 'text' : 'password'}
                  value={firecrawlApiKey}
                />
                <Button
                  aria-label={showFirecrawlKey ? (zh ? '隐藏 Firecrawl API Key' : 'Hide Firecrawl API key') : (zh ? '显示 Firecrawl API Key' : 'Show Firecrawl API key')}
                  aria-pressed={showFirecrawlKey}
                  onClick={() => setShowFirecrawlKey(prev => !prev)}
                  size="icon"
                  type="button"
                  variant="outline"
                >
                  {showFirecrawlKey ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                </Button>
                {config?.firecrawl.hasApiKey ? (
                  <Button
                    aria-label={zh ? '清除 Firecrawl API Key' : 'Clear saved Firecrawl API key'}
                    aria-pressed={clearFirecrawlKey}
                    onClick={() => {
                      setClearFirecrawlKey(prev => !prev)
                      setFirecrawlApiKey('')
                    }}
                    size="icon"
                    type="button"
                    variant={clearFirecrawlKey ? 'destructive' : 'outline'}
                  >
                    <Trash2Icon aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            </Field>
          </FieldGroup>
        </FieldSet>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-agent-confirm=""
            data-testid="settings-save-research-sources-btn"
            disabled={saveMutation.isPending || !isAdmin}
            onClick={handleSave}
            size="sm"
            type="button"
          >
            {saveMutation.isPending
              ? (zh ? '正在保存…' : 'Saving…')
              : (zh ? '保存科研数据源配置' : 'Save Research Sources')}
          </Button>
          {savedNotice ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" role="status">
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-primary" />
              <span>{zh ? '已保存科研数据源与受保护密钥配置。' : 'Research source settings saved.'}</span>
            </span>
          ) : null}
        </div>

        {saveError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '科研数据源保存失败' : 'Failed to save research sources'}</AlertTitle>
            <AlertDescription className="text-xs">{saveError}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </WorkspaceCard>
  )
}
