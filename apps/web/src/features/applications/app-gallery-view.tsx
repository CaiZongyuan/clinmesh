import type {
  AnalyticalModelDescriptor,
  AppPackageImportPreflightResponse,
  AppSummary,
  ClinicalPlaybookSummary,
} from '@clinmesh/contracts/applications'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@clinmesh/ui/components/sheet'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  BlocksIcon,
  BookOpenIcon,
  Code2Icon,
  DatabaseIcon,
  GitForkIcon,
  LayersIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  confirmImportClinicalAppPackage,
  createClinicalApp,
  deleteClinicalApp,
  forkClinicalApp,
  preflightImportClinicalAppPackage,
} from './applications-api.ts'

export interface AppGalleryViewProps {
  readonly apps: readonly AppSummary[]
  readonly models: readonly AnalyticalModelDescriptor[]
  readonly playbooks: readonly ClinicalPlaybookSummary[]
  readonly loading: boolean
  readonly session: SessionContext
  readonly locale: 'zh-CN' | 'en-US'
  readonly onOpenApp: (appId: string) => void
  readonly onOpenStudio: (appId: string) => void
}

type ScopeFilter = 'all' | 'built-in' | 'personal' | 'workspace'

export function AppGalleryView({
  apps,
  models,
  playbooks,
  loading,
  session,
  locale,
  onOpenApp,
  onOpenStudio,
}: AppGalleryViewProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [search, setSearch] = useState('')

  // Create New App dialog state
  const [createOpen, setCreateOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newSpecialty, setNewSpecialty] = useState('endocrinology')
  const [newRuntimeMode, setNewRuntimeMode] = useState<'host-native' | 'sandbox-tsx'>('host-native')

  // Fail-Closed Import App Package dialog state
  const [importOpen, setImportOpen] = useState(false)
  const [importRawJson, setImportRawJson] = useState('')
  const [importTitleOverride, setImportTitleOverride] = useState('')
  const [preflight, setPreflight] = useState<AppPackageImportPreflightResponse | null>(null)
  const [importError, setImportError] = useState<string | null>(null)

  // Playbook viewer sheet
  const [selectedPlaybook, setSelectedPlaybook] = useState<ClinicalPlaybookSummary | null>(null)

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase()
    return apps.filter((app) => {
      if (scopeFilter !== 'all' && app.shareScope !== scopeFilter) return false
      if (!q) return true
      return (
        app.title.toLowerCase().includes(q)
        || app.description.toLowerCase().includes(q)
        || app.specialty.toLowerCase().includes(q)
        || app.tags.some(t => t.toLowerCase().includes(q))
      )
    })
  }, [apps, scopeFilter, search])

  const createMutation = useMutation({
    mutationFn: () => createClinicalApp({
      title: newTitle.trim(),
      specialty: newSpecialty,
      runtimeMode: newRuntimeMode,
    }),
    onSuccess: (created) => {
      setCreateOpen(false)
      setNewTitle('')
      void queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
      onOpenStudio(created.app.appId)
    },
  })

  const forkMutation = useMutation({
    mutationFn: (appId: string) => forkClinicalApp(appId),
    onSuccess: (forked) => {
      void queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
      onOpenStudio(forked.app.appId)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (appId: string) => deleteClinicalApp(appId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
    },
  })

  const preflightMutation = useMutation({
    mutationFn: async () => {
      setImportError(null)
      const parsed = JSON.parse(importRawJson) as unknown
      return preflightImportClinicalAppPackage(parsed)
    },
    onSuccess: (res) => {
      setPreflight(res)
    },
    onError: (err) => {
      setPreflight(null)
      setImportError(err instanceof Error ? err.message : String(err))
    },
  })

  const confirmImportMutation = useMutation({
    mutationFn: async () => {
      const parsed = JSON.parse(importRawJson) as unknown
      return confirmImportClinicalAppPackage({
        packageJson: parsed,
        ...(importTitleOverride.trim() ? { titleOverride: importTitleOverride.trim() } : {}),
      })
    },
    onSuccess: (imported) => {
      setImportOpen(false)
      setImportRawJson('')
      setImportTitleOverride('')
      setPreflight(null)
      void queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
      onOpenStudio(imported.app.appId)
    },
    onError: (err) => {
      setImportError(err instanceof Error ? err.message : String(err))
    },
  })

  const specialtyCohortModels = models.filter(m => m.sourceKind === 'duckdb-lakehouse-cohort')

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" data-cm-apps-gallery="true">
      {/* Gallery Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-4 py-3 sm:px-6">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
            <BlocksIcon aria-hidden="true" className="size-4 text-primary" />
            <span>{zh ? 'ClinMesh 自定义临床应用平台' : 'ClinMesh Clinical Application Platform'}</span>
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {zh
              ? `工作区持久留存（跨 Epoch） · 当前实时锁死 Epoch=${session.actor.epoch} · 受信原生 React + 隔离 React 19 TSX 沙箱 + DuckDB 开源专病队列`
              : `Workspace-persistent across Epochs · Active Epoch=${session.actor.epoch} · Host-Native React + Isolated TSX Sandbox + DuckDB Specialty Cohorts`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="apps-open-import-btn"
            onClick={() => {
              setImportOpen(true)
              setPreflight(null)
              setImportError(null)
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            <UploadIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '安全导入应用包' : 'Import App Package'}</span>
          </Button>
          <Button
            data-testid="apps-open-create-btn"
            onClick={() => setCreateOpen(true)}
            size="sm"
            type="button"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '新建自定义应用' : 'New Custom App'}</span>
          </Button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 pb-12">
          {/* Filter + Search Row */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ['all', zh ? `全部 (${apps.length})` : `All (${apps.length})`],
                ['built-in', zh ? '官方专病模板' : 'Built-in Templates'],
                ['personal', zh ? '我的个人应用' : 'Personal Apps'],
                ['workspace', zh ? '工作区共享' : 'Workspace Shared'],
              ] as const).map(([key, label]) => (
                <Button
                  key={key}
                  onClick={() => setScopeFilter(key)}
                  size="xs"
                  type="button"
                  variant={scopeFilter === key ? 'secondary' : 'ghost'}
                >
                  {label}
                </Button>
              ))}
            </div>
            <div className="relative w-full max-w-xs">
              <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={zh ? '搜索临床应用' : 'Search applications'}
                className="h-8 pl-8 text-xs"
                onChange={e => setSearch(e.target.value)}
                placeholder={zh ? '搜索专病、标签或应用名称…' : 'Search specialty, tag, or title…'}
                value={search}
              />
            </div>
          </div>

          {/* App Cards Grid */}
          {loading ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {zh ? '正在加载临床应用与 DuckDB 专病队列…' : 'Loading applications & DuckDB cohorts…'}
            </div>
          ) : filteredApps.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center text-xs text-muted-foreground">
                {zh ? '当前筛选条件下暂无应用，可点击右上角「新建自定义应用」或从官方专病模板一键 Fork。' : 'No matching apps.'}
              </CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {filteredApps.map((app) => {
                const canEdit = app.shareScope !== 'built-in' && (app.ownerActorId === session.actor.actorId || session.actor.roleCode === 'administrator')
                return (
                  <Card className="flex flex-col justify-between transition-colors hover:border-primary/40" data-testid={`app-card-${app.slug}`} key={app.appId}>
                    <CardHeader className="pb-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <CardTitle className="text-sm font-semibold">{app.title}</CardTitle>
                          {app.subtitle ? (
                            <CardDescription className="mt-0.5 text-xs">{app.subtitle}</CardDescription>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Badge className="font-mono text-[10px]" variant="outline">
                            {app.runtimeMode === 'sandbox-tsx' ? 'TSX Sandbox' : 'Host-Native'}
                          </Badge>
                          <Badge className="text-[10px]" variant={app.shareScope === 'built-in' ? 'secondary' : 'outline'}>
                            {app.shareScope === 'built-in'
                              ? (zh ? '官方模板' : 'Built-in')
                              : app.shareScope === 'workspace'
                                ? (zh ? '工作区共享' : 'Workspace')
                                : (zh ? '个人应用' : 'Personal')}
                          </Badge>
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-3 pt-0">
                      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{app.description}</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {app.tags.slice(0, 5).map(tag => (
                          <Badge className="h-4 px-1.5 text-[10px]" key={tag} variant="outline">{tag}</Badge>
                        ))}
                        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                          {app.pageCount}P · {app.queryCount}Q · v{app.latestVersionNumber}
                          {app.hasUnpublishedDraft ? (zh ? ' (有草稿)' : ' (draft)') : ''}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button
                          data-testid={`app-open-btn-${app.slug}`}
                          onClick={() => onOpenApp(app.appId)}
                          size="xs"
                          type="button"
                        >
                          <PlayIcon aria-hidden="true" className="size-3" />
                          <span>{zh ? '打开运行' : 'Open App'}</span>
                        </Button>
                        {canEdit ? (
                          <>
                            <Button
                              data-testid={`app-studio-btn-${app.slug}`}
                              onClick={() => onOpenStudio(app.appId)}
                              size="xs"
                              type="button"
                              variant="secondary"
                            >
                              <PencilIcon aria-hidden="true" className="size-3" />
                              <span>Studio</span>
                            </Button>
                            <Button
                              aria-label={zh ? `删除应用 ${app.title}` : `Delete ${app.title}`}
                              data-agent-confirm="true"
                              disabled={deleteMutation.isPending}
                              onClick={() => deleteMutation.mutate(app.appId)}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              <Trash2Icon aria-hidden="true" className="size-3 text-muted-foreground" />
                            </Button>
                          </>
                        ) : (
                          <Button
                            data-testid={`app-fork-card-btn-${app.slug}`}
                            disabled={forkMutation.isPending}
                            onClick={() => forkMutation.mutate(app.appId)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            <GitForkIcon aria-hidden="true" className="size-3" />
                            <span>{zh ? 'Fork 自定义' : 'Fork'}</span>
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )}

          {/* Open-Source Specialty DuckDB Cohorts Strip */}
          <section className="space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <DatabaseIcon aria-hidden="true" className="size-4 text-primary" />
              <span>{zh ? '已就绪开源专病 DuckDB Parquet 队列（Zone 2 临床只读语义层）' : 'Open-Source Specialty DuckDB Parquet Cohorts'}</span>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              {specialtyCohortModels.map(m => (
                <Card key={m.id}>
                  <CardContent className="space-y-1.5 p-3.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{m.title}</span>
                      <Badge className="font-mono text-[10px]" variant="secondary">{m.rowCount} 行</Badge>
                    </div>
                    <div className="font-mono text-[10px] text-muted-foreground">{m.id} · {m.snapshotId}</div>
                    <div className="text-[11px] text-muted-foreground">{m.attribution}</div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* Clinical & App Builder Playbooks Library */}
          <section className="space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <BookOpenIcon aria-hidden="true" className="size-4 text-primary" />
              <span>{zh ? '临床应用与专病分析 Playbook 手册库（同步供 Agent 按需调用）' : 'Clinical & App Builder Playbooks'}</span>
            </div>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
              {playbooks.map(pb => (
                <Card className="transition-colors hover:border-primary/40" key={pb.id}>
                  <CardContent className="flex h-full flex-col justify-between gap-2 p-3 text-xs">
                    <div>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-semibold text-foreground">{pb.title}</span>
                        <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">{pb.category}</Badge>
                      </div>
                      <p className="mt-1 text-[11px] text-muted-foreground">{pb.summary}</p>
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[10px] text-muted-foreground">{pb.id}</span>
                      <Button onClick={() => setSelectedPlaybook(pb)} size="xs" type="button" variant="ghost">
                        {zh ? '阅读手册' : 'Read'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>
        </div>
      </div>

      {/* Create New App Dialog */}
      <Dialog onOpenChange={setCreateOpen} open={createOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{zh ? '新建自定义临床应用' : 'Create Custom Clinical App'}</DialogTitle>
            <DialogDescription className="text-xs">
              {zh
                ? '新建应用默认落在你的个人草稿区（personal），支持原生 React 多页组合或 esbuild 隔离 React 19 TSX 编码。'
                : 'New apps start as private personal drafts.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="space-y-1">
              <div className="font-medium text-foreground">{zh ? '应用标题' : 'App Title'}</div>
              <Input
                data-testid="create-app-title-input"
                onChange={e => setNewTitle(e.target.value)}
                placeholder={zh ? '例如：我的高血压随访工作台' : 'e.g., Hypertension Follow-up Board'}
                value={newTitle}
              />
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">{zh ? '专病领域' : 'Specialty'}</div>
              <Select onValueChange={(v) => { if (v) setNewSpecialty(v) }} value={newSpecialty}>
                <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="endocrinology">{zh ? '内分泌 / 糖尿病代谢' : 'Endocrinology'}</SelectItem>
                  <SelectItem value="cardiology">{zh ? '心内科 / 高血压心血管' : 'Cardiology'}</SelectItem>
                  <SelectItem value="nephrology">{zh ? '肾内科 / CKD' : 'Nephrology'}</SelectItem>
                  <SelectItem value="general">{zh ? '全科 / 通用临床分析' : 'General'}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">{zh ? '运行架构模式' : 'Runtime Mode'}</div>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  className="h-auto flex-col items-start gap-1 p-2.5 text-left"
                  onClick={() => setNewRuntimeMode('host-native')}
                  type="button"
                  variant={newRuntimeMode === 'host-native' ? 'secondary' : 'outline'}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <LayersIcon aria-hidden="true" className="size-3.5 text-primary" />
                    <span>Host-Native React</span>
                  </div>
                  <span className="text-[11px] font-normal text-muted-foreground">
                    {zh ? '零 iframe 多页原生组合 + DuckDB + 智能视图' : 'Native React pages + DuckDB + Intelligence UI'}
                  </span>
                </Button>
                <Button
                  className="h-auto flex-col items-start gap-1 p-2.5 text-left"
                  onClick={() => setNewRuntimeMode('sandbox-tsx')}
                  type="button"
                  variant={newRuntimeMode === 'sandbox-tsx' ? 'secondary' : 'outline'}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <Code2Icon aria-hidden="true" className="size-3.5 text-primary" />
                    <span>React 19 TSX Sandbox</span>
                  </div>
                  <span className="text-[11px] font-normal text-muted-foreground">
                    {zh ? '自由写 TSX + esbuild 单包 + SEP-1865' : 'Custom TSX + esbuild + SEP-1865'}
                  </span>
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button onClick={() => setCreateOpen(false)} size="sm" type="button" variant="outline">
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              data-testid="create-app-submit-btn"
              disabled={createMutation.isPending || !newTitle.trim()}
              onClick={() => createMutation.mutate()}
              size="sm"
              type="button"
            >
              {createMutation.isPending ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建并进入 Studio' : 'Create & Open Studio')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Fail-Closed Import App Package Dialog */}
      <Dialog onOpenChange={setImportOpen} open={importOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{zh ? '安全导入临床应用包（clinmesh.app-package.v1）' : 'Fail-Closed App Package Import'}</DialogTitle>
            <DialogDescription className="text-xs">
              {zh
                ? '先执行 SHA-256 完整性、Schema 与安全静态预检；确认后一律落为当前用户个人草稿（personal），绝不自动共享或提权。'
                : 'Runs SHA-256 + schema + security preflight first; always lands as a personal draft.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <Textarea
              aria-label="App Package JSON"
              className="min-h-40 font-mono text-[11px]"
              data-testid="import-package-json-input"
              onChange={(e) => {
                setImportRawJson(e.target.value)
                setPreflight(null)
              }}
              placeholder='粘贴导出的 *.app-package.json 内容…'
              value={importRawJson}
            />
            {importError ? (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{importError}</AlertDescription>
              </Alert>
            ) : null}
            {preflight ? (
              <Alert variant={preflight.ok ? 'default' : 'destructive'}>
                {preflight.ok ? (
                  <ShieldCheckIcon aria-hidden="true" className="size-4 text-success" />
                ) : (
                  <ShieldAlertIcon aria-hidden="true" className="size-4" />
                )}
                <AlertTitle className="text-xs font-semibold">
                  {preflight.ok
                    ? (zh ? '预检通过：可安全导入为个人草稿' : 'Preflight Passed')
                    : (zh ? '预检阻断（Fail-Closed）' : 'Preflight Blocked')}
                </AlertTitle>
                <AlertDescription className="mt-1 space-y-1 text-[11px]">
                  <div>
                    SHA-256：{preflight.checksumValid ? '✓ 一致' : '✗ 校验失败'} · 强制落地权限：<code>{preflight.forcedLandingScope}</code>
                  </div>
                  {preflight.manifestSummary ? (
                    <div>
                      应用：{preflight.manifestSummary.title}（{preflight.manifestSummary.runtimeMode} · {preflight.manifestSummary.pageCount} 页 · {preflight.manifestSummary.queryCount} 查询）
                    </div>
                  ) : null}
                  {preflight.validation.issues.slice(0, 4).map((iss, idx) => (
                    <div key={idx}>[{iss.code}] {iss.message}</div>
                  ))}
                </AlertDescription>
              </Alert>
            ) : null}
            {preflight?.ok ? (
              <Input
                onChange={e => setImportTitleOverride(e.target.value)}
                placeholder={zh ? '可选：自定义导入后的应用名称' : 'Optional title override'}
                value={importTitleOverride}
              />
            ) : null}
          </div>
          <DialogFooter>
            <Button onClick={() => setImportOpen(false)} size="sm" type="button" variant="outline">
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              data-testid="import-package-preflight-btn"
              disabled={preflightMutation.isPending || !importRawJson.trim()}
              onClick={() => preflightMutation.mutate()}
              size="sm"
              type="button"
              variant="secondary"
            >
              {preflightMutation.isPending ? (zh ? '校验中…' : 'Checking…') : (zh ? '1. 安全预检' : '1. Preflight')}
            </Button>
            <Button
              data-testid="import-package-confirm-btn"
              disabled={!preflight?.ok || confirmImportMutation.isPending}
              onClick={() => confirmImportMutation.mutate()}
              size="sm"
              type="button"
            >
              {confirmImportMutation.isPending ? (zh ? '导入中…' : 'Importing…') : (zh ? '2. 确认导入草稿' : '2. Import as Draft')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Playbook Viewer Sheet */}
      <Sheet onOpenChange={open => { if (!open) setSelectedPlaybook(null) }} open={selectedPlaybook !== null}>
        <SheetContent className="w-full max-w-lg overflow-y-auto sm:max-w-lg" side="right">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2 text-base">
              <BookOpenIcon aria-hidden="true" className="size-4 text-primary" />
              <span>{selectedPlaybook?.title}</span>
            </SheetTitle>
            <SheetDescription className="text-xs">{selectedPlaybook?.summary}</SheetDescription>
          </SheetHeader>
          <pre className="mt-4 rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
            {selectedPlaybook?.content}
          </pre>
        </SheetContent>
      </Sheet>
    </div>
  )
}
