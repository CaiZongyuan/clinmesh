import type {
  ResearchSourceConfig,
  UpdateResearchSourceConfigRequest,
} from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { Switch } from '@clinmesh/ui/components/switch'
import { EyeIcon, EyeOffIcon, ShieldCheckIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useState } from 'react'

export type ResearchLocale = 'zh-CN' | 'en' | 'en-US'

export function SourceConfigSheet({
  open,
  onOpenChange,
  locale,
  config,
  saving,
  errorMessage,
  isAdmin = true,
  onSave,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  locale: ResearchLocale
  config: ResearchSourceConfig | undefined
  saving: boolean
  errorMessage: string | null
  isAdmin?: boolean
  onSave: (input: UpdateResearchSourceConfigRequest, callbacks?: { readonly onSuccess?: () => void }) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [pubmedEnabled, setPubmedEnabled] = useState(true)
  const [pubmedEmail, setPubmedEmail] = useState('')
  const [pubmedApiKeyInput, setPubmedApiKeyInput] = useState('')
  const [clearPubmedKey, setClearPubmedKey] = useState(false)
  const [showPubmedKey, setShowPubmedKey] = useState(false)
  const [europePmcEnabled, setEuropePmcEnabled] = useState(true)
  const [preferFullTextXml, setPreferFullTextXml] = useState(true)
  const [openalexEnabled, setOpenalexEnabled] = useState(true)
  const [openalexMailto, setOpenalexMailto] = useState('')
  const [clinicalTrialsEnabled, setClinicalTrialsEnabled] = useState(true)
  const [preprintsEnabled, setPreprintsEnabled] = useState(true)
  const [zoteroEnabled, setZoteroEnabled] = useState(false)
  const [zoteroUrl, setZoteroUrl] = useState('http://127.0.0.1:23119')
  const [firecrawlEnabled, setFirecrawlEnabled] = useState(false)
  const [firecrawlBaseUrl, setFirecrawlBaseUrl] = useState('http://127.0.0.1:3002')
  const [firecrawlDomains, setFirecrawlDomains] = useState('')
  const [firecrawlApiKeyInput, setFirecrawlApiKeyInput] = useState('')
  const [clearFirecrawlKey, setClearFirecrawlKey] = useState(false)
  const [showFirecrawlKey, setShowFirecrawlKey] = useState(false)

  useEffect(() => {
    if (!config) return
    setPubmedEnabled(config.pubmed.enabled)
    setPubmedEmail(config.pubmed.email ?? '')
    setPubmedApiKeyInput('')
    setClearPubmedKey(false)
    setEuropePmcEnabled(config.europePmc.enabled)
    setPreferFullTextXml(config.europePmc.preferFullTextXml)
    setOpenalexEnabled(config.openalex.enabled)
    setOpenalexMailto(config.openalex.mailto ?? '')
    setClinicalTrialsEnabled(config.clinicalTrials.enabled)
    setPreprintsEnabled(config.preprints.enabled)
    setZoteroEnabled(config.zoteroLocal.enabled)
    setZoteroUrl(config.zoteroLocal.baseUrl)
    setFirecrawlEnabled(config.firecrawl.enabled)
    setFirecrawlBaseUrl(config.firecrawl.baseUrl ?? 'http://127.0.0.1:3002')
    setFirecrawlDomains(config.firecrawl.allowedDomains.join(', '))
    setFirecrawlApiKeyInput('')
    setClearFirecrawlKey(false)
  }, [config, open])

  const handleSubmit = () => {
    const domains = firecrawlDomains
      .split(/[,;\n]/)
      .map(s => s.trim())
      .filter(Boolean)

    const nextPubmedKey = clearPubmedKey
      ? null
      : (pubmedApiKeyInput.trim().length > 0 ? pubmedApiKeyInput.trim() : undefined)
    const nextFirecrawlKey = clearFirecrawlKey
      ? null
      : (firecrawlApiKeyInput.trim().length > 0 ? firecrawlApiKeyInput.trim() : undefined)

    onSave(
      {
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
          baseUrl: zoteroUrl.trim() || 'http://127.0.0.1:23119',
        },
        firecrawl: {
          enabled: firecrawlEnabled,
          baseUrl: firecrawlBaseUrl.trim() || null,
          allowedDomains: domains,
          ...(nextFirecrawlKey !== undefined ? { apiKey: nextFirecrawlKey } : {}),
        },
      },
      {
        onSuccess: () => {
          setPubmedApiKeyInput('')
          setClearPubmedKey(false)
          setFirecrawlApiKeyInput('')
          setClearFirecrawlKey(false)
        },
      },
    )
  }

  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetContent
        className="w-full overflow-y-auto sm:max-w-lg"
        data-testid="research-source-config-sheet"
        side="right"
      >
        <SheetHeader>
          <SheetTitle>
            {zh ? '科研数据源与采集器配置' : 'Research Source Connectors'}
          </SheetTitle>
          <SheetDescription className="text-xs">
            {zh
              ? '默认内置免费官方学术 API，可选通过纯 HTTP 对接本机 Firecrawl Local；API 密钥仅写入本机受保护 0600 密钥文件或环境变量，绝不入 SQLite 或明文回传。'
              : 'Free official academic APIs built in, plus optional HTTP-only Firecrawl Local adapter. API secrets stay in protected 0600 local storage or env and are never returned raw.'}
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-4 px-4 pb-4">
          {!isAdmin ? (
            <Alert>
              <AlertTitle>{zh ? '管理员只读保护' : 'Administrator Required for Changes'}</AlertTitle>
              <AlertDescription className="text-xs">
                {zh
                  ? '工作区数据源与 API 密钥修改仅向管理员（administrator）岗位开放。'
                  : 'Saving workspace source settings and API keys is restricted to the administrator role.'}
              </AlertDescription>
            </Alert>
          ) : null}

          {errorMessage ? (
            <Alert variant="destructive">
              <AlertTitle>{zh ? '配置保存失败' : 'Failed to save configuration'}</AlertTitle>
              <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          {/* Free Academic APIs */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Label className="text-sm font-medium">PubMed E-utilities</Label>
                <Badge variant={config?.pubmed.hasApiKey ? 'success' : 'secondary'}>
                  {config?.pubmed.hasApiKey
                    ? (zh ? '已配置 NCBI Key' : 'NCBI Key active')
                    : (zh ? '免费免密钥模式' : 'Free keyless mode')}
                </Badge>
              </div>
              <Switch
                aria-label="PubMed"
                checked={pubmedEnabled}
                onCheckedChange={setPubmedEnabled}
              />
            </div>
            <Input
              aria-label={zh ? 'NCBI 联系邮箱' : 'NCBI contact email'}
              onChange={e => setPubmedEmail(e.currentTarget.value)}
              placeholder={zh ? '可选：NCBI 联系邮箱（遵循官方礼貌协议）' : 'Optional NCBI email'}
              value={pubmedEmail}
            />
            <div className="flex items-center gap-1.5">
              <Input
                aria-label={zh ? 'NCBI API Key（只写，不回显）' : 'NCBI API Key (write-only)'}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                className="flex-1"
                data-agent-secret=""
                data-testid="sheet-pubmed-apikey-input"
                disabled={clearPubmedKey}
                onChange={e => setPubmedApiKeyInput(e.currentTarget.value)}
                placeholder={
                  clearPubmedKey
                    ? (zh ? '保存后将清除已存本机 NCBI Key' : 'Will clear stored local NCBI key on save')
                    : config?.pubmed.hasApiKey
                      ? (zh ? '已保存 NCBI Key（留空保持不变，输入新值可轮换）' : 'NCBI key configured (leave blank to keep)')
                      : (zh ? '可选：输入 NCBI_API_KEY 提速至 10 req/s' : 'Optional NCBI_API_KEY (10 req/s)')
                }
                spellCheck={false}
                type={showPubmedKey ? 'text' : 'password'}
                value={pubmedApiKeyInput}
              />
              <Button
                aria-label={showPubmedKey ? (zh ? '隐藏 NCBI API Key' : 'Hide NCBI API key') : (zh ? '显示 NCBI API Key' : 'Show NCBI API key')}
                aria-pressed={showPubmedKey}
                onClick={() => setShowPubmedKey(prev => !prev)}
                size="icon"
                type="button"
                variant="outline"
              >
                {showPubmedKey ? <EyeOffIcon aria-hidden="true" className="size-4" /> : <EyeIcon aria-hidden="true" className="size-4" />}
              </Button>
              {config?.pubmed.hasApiKey ? (
                <Button
                  aria-label={zh ? '清除已保存的 NCBI API Key' : 'Clear saved NCBI API key'}
                  aria-pressed={clearPubmedKey}
                  data-testid="sheet-clear-pubmed-key-btn"
                  onClick={() => {
                    setClearPubmedKey(prev => !prev)
                    setPubmedApiKeyInput('')
                  }}
                  size="icon"
                  type="button"
                  variant={clearPubmedKey ? 'destructive' : 'outline'}
                >
                  <Trash2Icon aria-hidden="true" className="size-4" />
                </Button>
              ) : null}
            </div>
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <Label className="text-sm font-medium">Europe PMC (OA JATS XML)</Label>
              <Switch
                aria-label="Europe PMC"
                checked={europePmcEnabled}
                onCheckedChange={setEuropePmcEnabled}
              />
            </div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{zh ? '优先提取开放获取 JATS XML 结构化全文段落' : 'Prefer OA JATS XML full-text extraction'}</span>
              <Switch
                aria-label={zh ? '优先提取 JATS XML' : 'Prefer JATS XML'}
                checked={preferFullTextXml}
                disabled={!europePmcEnabled}
                onCheckedChange={setPreferFullTextXml}
              />
            </div>
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <Label className="text-sm font-medium">OpenAlex</Label>
              <Switch
                aria-label="OpenAlex"
                checked={openalexEnabled}
                onCheckedChange={setOpenalexEnabled}
              />
            </div>
            <Input
              aria-label={zh ? 'OpenAlex Polite Pool 邮箱' : 'OpenAlex mailto'}
              onChange={e => setOpenalexMailto(e.currentTarget.value)}
              placeholder={zh ? '可选：OpenAlex mailto（加速礼貌池）' : 'Optional OpenAlex mailto'}
              value={openalexMailto}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <Label className="text-sm font-medium">ClinicalTrials.gov v2</Label>
            <Switch
              aria-label="ClinicalTrials.gov"
              checked={clinicalTrialsEnabled}
              onCheckedChange={setClinicalTrialsEnabled}
            />
          </div>

          <div className="flex items-center justify-between">
            <Label className="text-sm font-medium">
              {zh ? '预印本（arXiv / bioRxiv / medRxiv）' : 'Preprints (arXiv / bioRxiv / medRxiv)'}
            </Label>
            <Switch
              aria-label="Preprints"
              checked={preprintsEnabled}
              onCheckedChange={setPreprintsEnabled}
            />
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Label className="text-sm font-medium">Zotero Local API</Label>
                <Badge variant="outline">{zh ? '仅本机回环' : 'Loopback only'}</Badge>
              </div>
              <Switch
                aria-label="Zotero Local"
                checked={zoteroEnabled}
                onCheckedChange={setZoteroEnabled}
              />
            </div>
            <Input
              aria-label={zh ? 'Zotero Local 地址' : 'Zotero Local URL'}
              disabled={!zoteroEnabled}
              onChange={e => setZoteroUrl(e.currentTarget.value)}
              placeholder="http://127.0.0.1:23119"
              value={zoteroUrl}
            />
          </div>

          <Separator />

          {/* Optional External Firecrawl HTTP Adapter */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Label className="text-sm font-medium">Firecrawl HTTP Adapter</Label>
                <Badge variant={config?.firecrawl.enabled ? 'info' : 'secondary'}>
                  {config?.firecrawl.enabled
                    ? (zh ? '已启用' : 'Enabled')
                    : (zh ? '可选外接' : 'Optional')}
                </Badge>
              </div>
              <Switch
                aria-label="Firecrawl"
                checked={firecrawlEnabled}
                onCheckedChange={setFirecrawlEnabled}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {zh
                ? '纯 HTTP 客户端（零 AGPL 源码入仓），支持本机单二进制 Firecrawl Local（http://127.0.0.1:3002）或 HTTPS 自建服务，强制域名白名单、DNS 重绑定防护与 SSRF 拦截。'
                : 'Pure HTTP client (zero AGPL code embedded) for Firecrawl Local (http://127.0.0.1:3002) or HTTPS self-hosted endpoints with domain allowlist, DNS rebinding guard, and SSRF protection.'}
            </p>
            <Input
              aria-label={zh ? 'Firecrawl 端点地址' : 'Firecrawl Base URL'}
              onChange={e => setFirecrawlBaseUrl(e.currentTarget.value)}
              placeholder="http://127.0.0.1:3002"
              value={firecrawlBaseUrl}
            />
            <Input
              aria-label={zh ? '允许采集的域名白名单' : 'Allowed domains'}
              onChange={e => setFirecrawlDomains(e.currentTarget.value)}
              placeholder={zh ? '允许域名（逗号分隔，例如 who.int, nice.org.uk, fda.gov）' : 'Allowed domains (comma-separated, e.g. who.int, nice.org.uk, fda.gov)'}
              value={firecrawlDomains}
            />
            <div className="flex items-center gap-1.5">
              <Input
                aria-label={zh ? 'Firecrawl API Key（只写，不回显）' : 'Firecrawl API Key (write-only)'}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                className="flex-1"
                data-agent-secret=""
                data-testid="sheet-firecrawl-apikey-input"
                disabled={clearFirecrawlKey}
                onChange={e => setFirecrawlApiKeyInput(e.currentTarget.value)}
                placeholder={
                  clearFirecrawlKey
                    ? (zh ? '保存后将清除已存本机 Firecrawl Key' : 'Will clear stored local Firecrawl key on save')
                    : config?.firecrawl.hasApiKey
                      ? (zh ? '已保存 Firecrawl Key（留空保持不变，输入新值可轮换）' : 'Firecrawl key configured (leave blank to keep)')
                      : (zh ? '可选：仅在接入受信任云端/鉴权端点时填写 Firecrawl API Key' : 'Optional Firecrawl API Key')
                }
                spellCheck={false}
                type={showFirecrawlKey ? 'text' : 'password'}
                value={firecrawlApiKeyInput}
              />
              <Button
                aria-label={showFirecrawlKey ? (zh ? '隐藏 Firecrawl API Key' : 'Hide Firecrawl API key') : (zh ? '显示 Firecrawl API Key' : 'Show Firecrawl API key')}
                aria-pressed={showFirecrawlKey}
                onClick={() => setShowFirecrawlKey(prev => !prev)}
                size="icon"
                type="button"
                variant="outline"
              >
                {showFirecrawlKey ? <EyeOffIcon aria-hidden="true" className="size-4" /> : <EyeIcon aria-hidden="true" className="size-4" />}
              </Button>
              {config?.firecrawl.hasApiKey ? (
                <Button
                  aria-label={zh ? '清除已保存的 Firecrawl API Key' : 'Clear saved Firecrawl API key'}
                  aria-pressed={clearFirecrawlKey}
                  data-testid="sheet-clear-firecrawl-key-btn"
                  onClick={() => {
                    setClearFirecrawlKey(prev => !prev)
                    setFirecrawlApiKeyInput('')
                  }}
                  size="icon"
                  type="button"
                  variant={clearFirecrawlKey ? 'destructive' : 'outline'}
                >
                  <Trash2Icon aria-hidden="true" className="size-4" />
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>
                {config?.firecrawl.hasApiKey
                  ? (zh ? '服务端已检测到 Firecrawl Key（已脱敏，绝不发往未信任第三方主机）' : 'Firecrawl Key configured on server (redacted; never sent to untrusted hosts)')
                  : (zh ? '本地无密钥模式（如需云端/受保护密钥可由管理员在此填写或通过环境变量配置）' : 'Keyless local mode (admins can enter a key above or via server env)')}
              </span>
            </div>
          </div>
        </div>

        <SheetFooter>
          <Button
            data-agent-confirm=""
            data-testid="save-source-config-btn"
            disabled={saving || !isAdmin}
            onClick={handleSubmit}
            type="button"
          >
            {saving
              ? (zh ? '正在保存…' : 'Saving…')
              : (zh ? '保存数据源配置' : 'Save Source Settings')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
