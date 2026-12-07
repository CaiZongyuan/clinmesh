import {
  appManifestSchema,
  type AppDetailResponse,
  type AppValidationIssue,
  type CompileAppTsxResponse,
} from '@clinmesh/contracts/applications'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeftIcon,
  BotIcon,
  CheckCircle2Icon,
  Code2Icon,
  EyeIcon,
  FileCode2Icon,
  HistoryIcon,
  PlayIcon,
  RocketIcon,
  RotateCcwIcon,
  SaveIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import {
  createAgentSession,
  getAgentSession,
  sendAgentMessage,
} from '../assistant/index.ts'
import {
  compileClinicalAppTsx,
  getClinicalAppDetail,
  publishClinicalApp,
  rollbackClinicalApp,
  runBatchAnalyticalQueries,
  saveClinicalAppDraft,
} from './applications-api.ts'
import { HostNativeAppBlock } from './host-native-blocks.tsx'

export interface AppStudioViewProps {
  readonly appId: string
  readonly session: SessionContext
  readonly locale: 'zh-CN' | 'en-US'
  readonly onBackToApp: (appId: string) => void
  readonly onBackToGallery: () => void
  readonly onNavigateWorkspace: (path: string) => void
  readonly onOpenAssistantWithPrompt: (prompt: string) => void
}

type StudioTab = 'manifest' | 'tsx' | 'builder' | 'health' | 'versions'

export function AppStudioView({
  appId,
  session,
  locale,
  onBackToApp,
  onBackToGallery,
  onNavigateWorkspace,
  onOpenAssistantWithPrompt,
}: AppStudioViewProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const pendingAppsTarget = useSpaceNavigationStore(s => s.pendingAppsTarget)
  const consumePendingAppsTarget = useSpaceNavigationStore(s => s.consumePendingAppsTarget)
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)

  const detailQuery = useQuery({
    queryKey: ['clinical-app-studio-detail', appId, session.actor.workspaceId],
    queryFn: ({ signal }) => getClinicalAppDetail(appId, undefined, signal),
  })

  const [tab, setTab] = useState<StudioTab>('manifest')
  const [manifestText, setManifestText] = useState('')
  const [tsxText, setTsxText] = useState('')
  const [changeSummary, setChangeSummary] = useState('')
  const [parseError, setParseError] = useState<string | null>(null)
  const [compileResult, setCompileResult] = useState<CompileAppTsxResponse | null>(null)
  const [banner, setBanner] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null)
  const [previewPageIdx, setPreviewPageIdx] = useState(0)

  // AI App Builder copilot state
  const [builderPrompt, setBuilderPrompt] = useState('')
  const [builderSessionId, setBuilderSessionId] = useState<string | null>(null)
  const [builderBusy, setBuilderBusy] = useState(false)
  const [builderLog, setBuilderLog] = useState<Array<{ role: 'user' | 'assistant'; text: string }>>([])

  // Load latest draft version (not just published) when opening Studio
  const latestVersionNum = detailQuery.data?.app.latestVersionNumber
  const draftQuery = useQuery({
    queryKey: ['clinical-app-studio-draft', appId, latestVersionNum],
    queryFn: ({ signal }) => getClinicalAppDetail(appId, latestVersionNum, signal),
    enabled: latestVersionNum !== undefined,
  })

  const activeDetail: AppDetailResponse | undefined = draftQuery.data ?? detailQuery.data

  useEffect(() => {
    if (!activeDetail) return
    setManifestText(JSON.stringify(activeDetail.manifest, null, 2))
    setTsxText(activeDetail.sourceFiles['src/App.tsx'] ?? '')
    if (activeDetail.manifest.runtimeMode === 'sandbox-tsx' && tab === 'manifest' && activeDetail.sourceFiles['src/App.tsx']) {
      setTab('tsx')
    }
  }, [activeDetail?.activeVersion.versionId])

  useEffect(() => {
    if (!pendingAppsTarget?.studioTab) return
    if (pendingAppsTarget.appId && pendingAppsTarget.appId !== appId) return
    const target = consumePendingAppsTarget()
    if (target?.studioTab) {
      setTab(target.studioTab)
    }
  }, [appId, consumePendingAppsTarget, pendingAppsTarget])

  useEffect(() => {
    reportSpaceView('apps', {
      activeTab: tab,
      availableTabs: [
        { value: 'manifest', label: 'Manifest JSON', active: tab === 'manifest' },
        { value: 'tsx', label: 'React 19 TSX', active: tab === 'tsx' },
        { value: 'builder', label: zh ? 'AI 构建助手' : 'AI Builder', active: tab === 'builder' },
        { value: 'health', label: zh ? '体检 & Diff' : 'Health', active: tab === 'health' },
        { value: 'versions', label: zh ? '版本' : 'Versions', active: tab === 'versions' },
      ],
      entities: {
        appRouteMode: 'studio',
        appId,
        studioTab: tab,
      },
    })
  }, [appId, reportSpaceView, tab, zh])

  const parsedManifest = useMemo(() => {
    if (!manifestText.trim()) return activeDetail?.manifest ?? null
    try {
      const parsed = appManifestSchema.parse(JSON.parse(manifestText))
      setParseError(null)
      return parsed
    } catch (error) {
      setParseError(error instanceof Error ? error.message : String(error))
      return activeDetail?.manifest ?? null
    }
  }, [activeDetail?.manifest, manifestText])

  const previewPage = parsedManifest?.pages[previewPageIdx] ?? parsedManifest?.pages[0]
  const previewQueries = useMemo(() => {
    if (!parsedManifest || !previewPage) return []
    const ids = new Set<string>()
    for (const b of previewPage.blocks) {
      if (b.type === 'kpi-grid' || b.type === 'chart' || b.type === 'data-table') ids.add(b.queryId)
    }
    return parsedManifest.queries.filter(q => ids.has(q.id))
  }, [parsedManifest, previewPage])

  const previewBatchQuery = useQuery({
    queryKey: ['app-studio-preview-batch', appId, session.actor.epoch, previewPage?.id, previewQueries],
    queryFn: ({ signal }) => runBatchAnalyticalQueries({ queries: previewQueries, includeProfile: true, appId }, signal),
    enabled: previewQueries.length > 0,
  })

  const buildSourceMap = (): Record<string, string> => {
    const base: Record<string, string> = activeDetail ? { ...activeDetail.sourceFiles } : {}
    if (tsxText.trim().length > 0) base['src/App.tsx'] = tsxText
    return base
  }

  const refreshStudioQueries = async () => {
    await queryClient.invalidateQueries({ queryKey: ['clinical-apps-list'] })
    await queryClient.invalidateQueries({ queryKey: ['clinical-app-detail', appId] })
    await queryClient.invalidateQueries({ queryKey: ['clinical-app-studio-detail', appId] })
    await queryClient.invalidateQueries({ queryKey: ['clinical-app-studio-draft', appId] })
  }

  const saveMutation = useMutation({
    mutationFn: async () => {
      const manifest = appManifestSchema.parse(JSON.parse(manifestText))
      return saveClinicalAppDraft(appId, {
        manifest,
        sourceFiles: buildSourceMap(),
        changeSummary: changeSummary.trim() || (zh ? '在 App Studio 保存新草稿' : 'Saved draft in App Studio'),
        compileTsx: manifest.runtimeMode === 'sandbox-tsx',
      })
    },
    onSuccess: async (saved) => {
      setChangeSummary('')
      setBanner({
        tone: saved.validation.ok ? 'info' : 'danger',
        text: zh
          ? `已保存草稿 v${saved.activeVersion.versionNumber}（静态体检：${saved.validation.ok ? '通过' : `${saved.validation.errorCount} 项错误`}）。`
          : `Saved draft v${saved.activeVersion.versionNumber}.`,
      })
      await refreshStudioQueries()
    },
    onError: (err) => {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : String(err) })
    },
  })

  const compileMutation = useMutation({
    mutationFn: () => compileClinicalAppTsx({
      entryFile: 'src/App.tsx',
      sourceFiles: buildSourceMap(),
    }),
    onSuccess: (res) => {
      setCompileResult(res)
      setBanner({
        tone: res.ok ? 'info' : 'danger',
        text: res.ok
          ? (zh ? `esbuild 编译通过！单包体积 ${(res.bundleBytes / 1024).toFixed(1)} KB，耗时 ${res.durationMs} ms（零外链 CSP 已注入）。` : `Compiled in ${res.durationMs} ms (${res.bundleBytes} B).`)
          : (zh ? `编译或静态安全扫描未通过（${res.diagnostics.length} 项诊断）。` : `Compilation failed (${res.diagnostics.length} issues).`),
      })
    },
    onError: (err) => {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : String(err) })
    },
  })

  const publishMutation = useMutation({
    mutationFn: (shareScope: 'personal' | 'workspace') => publishClinicalApp(appId, {
      ...(activeDetail ? { versionNumber: activeDetail.activeVersion.versionNumber } : {}),
      shareScope,
    }),
    onSuccess: async (pub) => {
      setBanner({
        tone: 'info',
        text: zh
          ? `版本 v${pub.activeVersion.versionNumber} 已发布为「${pub.app.shareScope === 'workspace' ? '工作区共享' : '个人应用'}」。`
          : `Published v${pub.activeVersion.versionNumber} (${pub.app.shareScope}).`,
      })
      await refreshStudioQueries()
    },
    onError: (err) => {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : String(err) })
    },
  })

  const rollbackMutation = useMutation({
    mutationFn: (targetVersionNumber: number) => rollbackClinicalApp(appId, {
      targetVersionNumber,
      reason: '在 App Studio 执行版本回滚',
    }),
    onSuccess: async (rolled) => {
      setBanner({
        tone: 'info',
        text: zh ? `已安全回滚并生成发布版本 v${rolled.activeVersion.versionNumber}。` : `Rolled back to v${rolled.activeVersion.versionNumber}.`,
      })
      await refreshStudioQueries()
    },
    onError: (err) => {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : String(err) })
    },
  })

  const handleRunAiBuilder = async () => {
    const promptText = builderPrompt.trim()
    if (!promptText || builderBusy || !activeDetail) return
    setBuilderBusy(true)
    setBuilderLog(prev => [...prev, { role: 'user', text: promptText }])
    setBuilderPrompt('')
    try {
      let sid = builderSessionId
      if (!sid) {
        const created = await createAgentSession({
          title: `App Studio · ${activeDetail.manifest.title}`,
          encounterId: null,
          presentationEnabled: true,
          genUiMode: 'openui',
        })
        sid = created.session.sessionId
        setBuilderSessionId(sid)
      }
      const scopedInstruction = [
        `你正在 ClinMesh App Studio 中协作编辑临床应用 appId="${activeDetail.app.appId}"（当前模式=${activeDetail.manifest.runtimeMode}）。`,
        `请先调用 app_read({ appId: "${activeDetail.app.appId}" })，按用户需求通过 app_upsert_draft 更新草稿，并执行 app_validate_draft（若为 sandbox-tsx 请调用 app_compile_tsx 验证编译通过）。`,
        `用户需求：${promptText}`,
      ].join('\n')

      await sendAgentMessage(sid, { content: scopedInstruction })

      // Poll session until idle (bounded 90s)
      const deadline = Date.now() + 90_000
      let finalReply = zh ? '助手已完成草稿迭代，已同步刷新 Studio 编辑器与实时预览。' : 'Assistant updated the draft.'
      while (Date.now() < deadline) {
        await new Promise(r => window.setTimeout(r, 900))
        const detail = await getAgentSession(sid)
        if (detail.session.status !== 'running') {
          const lastAssistant = [...detail.messages].reverse().find(m => m.role === 'assistant')
          const textParts = lastAssistant?.blocks
            .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
            .map(b => b.text)
            .join('\n')
            .trim()
          if (textParts) finalReply = textParts
          break
        }
      }
      setBuilderLog(prev => [...prev, { role: 'assistant', text: finalReply }])
      await refreshStudioQueries()
    } catch (error) {
      setBuilderLog(prev => [
        ...prev,
        { role: 'assistant', text: `AI Builder 执行异常：${error instanceof Error ? error.message : String(error)}` },
      ])
    } finally {
      setBuilderBusy(false)
    }
  }

  if (detailQuery.isLoading || !activeDetail) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {zh ? '正在打开 App Studio…' : 'Opening App Studio…'}
      </div>
    )
  }

  const effectivePreviewBundleHtml = compileResult?.ok ? compileResult.bundleHtml : activeDetail.compiledBundleHtml

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" data-cm-app-studio={appId}>
      {/* Studio Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2">
        <div className="flex items-center gap-2">
          <Button onClick={() => onBackToApp(appId)} size="xs" type="button" variant="ghost">
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '返回应用视图' : 'Back to App'}</span>
          </Button>
          <Button onClick={onBackToGallery} size="xs" type="button" variant="ghost">
            <span>{zh ? '应用广场' : 'Gallery'}</span>
          </Button>
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-foreground">App Studio · {activeDetail.manifest.title}</span>
            <Badge className="font-mono text-[10px]" variant="outline">
              v{activeDetail.activeVersion.versionNumber} ({activeDetail.activeVersion.status})
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            aria-label={zh ? '变更说明' : 'Change summary'}
            className="h-7 w-48 text-xs"
            onChange={e => setChangeSummary(e.target.value)}
            placeholder={zh ? '本次草稿变更说明…' : 'Change summary…'}
            value={changeSummary}
          />
          <Button
            data-testid="studio-save-draft-btn"
            disabled={saveMutation.isPending || parseError !== null}
            onClick={() => saveMutation.mutate()}
            size="xs"
            type="button"
            variant="secondary"
          >
            <SaveIcon aria-hidden="true" className="size-3.5" />
            <span>{saveMutation.isPending ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存草稿' : 'Save Draft')}</span>
          </Button>
          <Button
            data-testid="studio-compile-tsx-btn"
            disabled={compileMutation.isPending || tsxText.trim().length === 0}
            onClick={() => compileMutation.mutate()}
            size="xs"
            type="button"
            variant="outline"
          >
            <PlayIcon aria-hidden="true" className="size-3.5" />
            <span>{compileMutation.isPending ? (zh ? '编译中…' : 'Compiling…') : (zh ? 'esbuild 编译 TSX' : 'Compile TSX')}</span>
          </Button>
          <Button
            data-testid="studio-publish-personal-btn"
            disabled={publishMutation.isPending || !activeDetail.canPublishPersonal}
            onClick={() => publishMutation.mutate('personal')}
            size="xs"
            type="button"
          >
            <RocketIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '发布个人版' : 'Publish Personal'}</span>
          </Button>
          {activeDetail.canPublishWorkspace ? (
            <Button
              data-agent-confirm="true"
              data-testid="studio-publish-workspace-btn"
              disabled={publishMutation.isPending}
              onClick={() => publishMutation.mutate('workspace')}
              size="xs"
              type="button"
              variant="outline"
            >
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>{zh ? '管理员发布共享' : 'Publish Workspace'}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {banner ? (
        <div className={`border-b px-4 py-1.5 text-xs ${banner.tone === 'danger' ? 'bg-destructive/10 text-destructive' : 'bg-info/10 text-foreground'}`}>
          {banner.text}
        </div>
      ) : null}

      {/* Split Workspace: Left Editor / AI Builder | Right Live Preview */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        {/* Left Authoring Column */}
        <div className="flex min-h-0 flex-col overflow-hidden">
          <div
            aria-label={zh ? 'App Studio 编辑区切换' : 'App Studio editor tabs'}
            className="flex flex-wrap items-center gap-1 border-b bg-muted/30 px-3 py-1.5"
            role="tablist"
          >
            <Button aria-selected={tab === 'manifest'} data-agent-nav-tab="manifest" onClick={() => setTab('manifest')} role="tab" size="xs" type="button" variant={tab === 'manifest' ? 'secondary' : 'ghost'}>
              <FileCode2Icon aria-hidden="true" className="size-3.5" />
              <span>Manifest JSON</span>
            </Button>
            <Button aria-selected={tab === 'tsx'} data-agent-nav-tab="tsx" onClick={() => setTab('tsx')} role="tab" size="xs" type="button" variant={tab === 'tsx' ? 'secondary' : 'ghost'}>
              <Code2Icon aria-hidden="true" className="size-3.5" />
              <span>React 19 TSX</span>
            </Button>
            <Button aria-selected={tab === 'builder'} data-agent-nav-tab="builder" data-testid="studio-tab-builder" onClick={() => setTab('builder')} role="tab" size="xs" type="button" variant={tab === 'builder' ? 'secondary' : 'ghost'}>
              <BotIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? 'AI 构建助手' : 'AI Builder'}</span>
            </Button>
            <Button aria-selected={tab === 'health'} data-agent-nav-tab="health" onClick={() => setTab('health')} role="tab" size="xs" type="button" variant={tab === 'health' ? 'secondary' : 'ghost'}>
              {activeDetail.validation.ok ? (
                <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-success" />
              ) : (
                <ShieldAlertIcon aria-hidden="true" className="size-3.5 text-destructive" />
              )}
              <span>{zh ? `体检 & Diff (${activeDetail.validation.errorCount})` : `Health (${activeDetail.validation.errorCount})`}</span>
            </Button>
            <Button aria-selected={tab === 'versions'} data-agent-nav-tab="versions" data-testid="studio-tab-versions" onClick={() => setTab('versions')} role="tab" size="xs" type="button" variant={tab === 'versions' ? 'secondary' : 'ghost'}>
              <HistoryIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? `版本 (${activeDetail.versions.length})` : `Versions (${activeDetail.versions.length})`}</span>
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {tab === 'manifest' ? (
              <div className="flex h-full flex-col gap-2">
                {parseError ? (
                  <Alert variant="destructive">
                    <AlertDescription className="font-mono text-xs">{parseError}</AlertDescription>
                  </Alert>
                ) : null}
                <Textarea
                  aria-label="App Manifest JSON"
                  className="min-h-[420px] flex-1 font-mono text-xs leading-relaxed"
                  data-testid="studio-manifest-editor"
                  onChange={e => setManifestText(e.target.value)}
                  value={manifestText}
                />
              </div>
            ) : tab === 'tsx' ? (
              <div className="flex h-full flex-col gap-2.5">
                <div className="text-xs text-muted-foreground">
                  {zh
                    ? 'src/App.tsx — 仅允许导入 "react" 与 "@clinmesh/app-sdk"，经服务端 esbuild 预编译为零外链单包并通过 SEP-1865 App Bridge 通信。'
                    : 'src/App.tsx — Only "react" and "@clinmesh/app-sdk" imports allowed; compiled via esbuild.'}
                </div>
                {compileResult && compileResult.diagnostics.length > 0 ? (
                  <Alert variant={compileResult.ok ? 'default' : 'destructive'}>
                    <AlertTitle className="text-xs">{zh ? 'esbuild 编译与安全诊断' : 'Compiler Diagnostics'}</AlertTitle>
                    <AlertDescription className="mt-1 space-y-1 font-mono text-[11px]">
                      {compileResult.diagnostics.map((d: AppValidationIssue, i: number) => (
                        <div key={i}>[{d.code}] {d.message}</div>
                      ))}
                    </AlertDescription>
                  </Alert>
                ) : null}
                <Textarea
                  aria-label="React 19 TSX Source"
                  className="min-h-[420px] flex-1 font-mono text-xs leading-relaxed"
                  data-testid="studio-tsx-editor"
                  onChange={e => setTsxText(e.target.value)}
                  placeholder="import React from 'react'&#10;import { AppCard } from '@clinmesh/app-sdk'&#10;export default function App() { return <AppCard title='自定义视图' /> }"
                  value={tsxText}
                />
              </div>
            ) : tab === 'builder' ? (
              <div className="flex h-full flex-col gap-3">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-1.5 text-sm">
                      <SparklesIcon aria-hidden="true" className="size-4 text-primary" />
                      <span>{zh ? 'AI App Builder（pi-durable 增量迭代与编译自愈）' : 'AI App Builder'}</span>
                    </CardTitle>
                    <CardDescription className="text-xs">
                      {zh
                        ? '使用自然语言让临床助手读取当前 Manifest/TSX、查询开源专病队列、更新草稿并自动通过静态体检与 esbuild 编译。'
                        : 'Ask the assistant to iterate manifest/TSX, validate, and compile.'}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2.5">
                    <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border bg-muted/20 p-2.5 text-xs">
                      {builderLog.length === 0 ? (
                        <div className="text-muted-foreground">
                          {zh
                            ? '示例指令：「新增一页按年龄分层展示心血管队列的柱状图和透视表，并自动完成静态体检」'
                            : 'Example: "Add a page with age-stratified cardiovascular cohort bar chart and pivot table."'}
                        </div>
                      ) : builderLog.map((entry, idx) => (
                        <div
                          className={`rounded-md p-2 ${entry.role === 'user' ? 'bg-primary/10 text-foreground' : 'border bg-card text-foreground'}`}
                          key={idx}
                        >
                          <div className="mb-0.5 text-[10px] font-semibold text-muted-foreground">
                            {entry.role === 'user' ? (zh ? '你' : 'You') : 'ClinMesh App Builder'}
                          </div>
                          <div className="whitespace-pre-wrap leading-relaxed">{entry.text}</div>
                        </div>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <Input
                        aria-label={zh ? '向 AI App Builder 发送需求' : 'Prompt AI App Builder'}
                        className="text-xs"
                        data-testid="studio-builder-input"
                        disabled={builderBusy}
                        onChange={e => setBuilderPrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault()
                            void handleRunAiBuilder()
                          }
                        }}
                        placeholder={zh ? '描述想要新增的页面、图表、智能视图块或 TSX 交互…' : 'Describe desired pages, charts, Intelligence UI blocks, or TSX controls…'}
                        value={builderPrompt}
                      />
                      <Button
                        data-testid="studio-builder-send-btn"
                        disabled={builderBusy || !builderPrompt.trim()}
                        onClick={() => { void handleRunAiBuilder() }}
                        size="sm"
                        type="button"
                      >
                        <SendIcon aria-hidden="true" className="size-3.5" />
                        <span>{builderBusy ? (zh ? '构建中…' : 'Building…') : (zh ? '执行' : 'Run')}</span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </div>
            ) : tab === 'health' ? (
              <div className="space-y-3 text-xs">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">{zh ? '相对已发布版本的结构化 Diff' : 'Diff from Published Version'}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-1.5">
                    {activeDetail.validation.diffFromPublished.length === 0 ? (
                      <div className="text-muted-foreground">{zh ? '与已发布版本一致，暂无结构差异。' : 'No differences from published version.'}</div>
                    ) : activeDetail.validation.diffFromPublished.map((d, i) => (
                      <div className="flex items-center gap-2 rounded-md border p-2" key={i}>
                        <Badge className="font-mono text-[10px]" variant="outline">{d.kind}</Badge>
                        <span>{d.summary}</span>
                      </div>
                    ))}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">{zh ? '静态安全与语义体检结果' : 'Static Validation Issues'}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-1.5">
                    {activeDetail.validation.issues.length === 0 ? (
                      <div className="text-success">{zh ? '全部校验通过，可安全发布。' : 'All validation checks passed.'}</div>
                    ) : activeDetail.validation.issues.map((issue, i) => (
                      <div className="rounded-md border p-2" key={i}>
                        <div className="font-medium text-foreground">[{issue.severity}] {issue.code}</div>
                        <div className="mt-0.5 text-muted-foreground">{issue.message}</div>
                      </div>
                    ))}
                  </CardContent>
                </Card>
              </div>
            ) : (
              <div className="space-y-2 text-xs">
                {activeDetail.versions.map(ver => (
                  <Card key={ver.versionId}>
                    <CardContent className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <div>
                        <div className="flex items-center gap-1.5 font-medium text-foreground">
                          <span className="font-mono">v{ver.versionNumber}</span>
                          <Badge className="h-4 px-1.5 text-[10px]" variant={ver.status === 'published' ? 'secondary' : 'outline'}>
                            {ver.status}
                          </Badge>
                          <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
                            {ver.authoredByKind}
                          </Badge>
                        </div>
                        <div className="mt-0.5 text-muted-foreground">{ver.changeSummary}</div>
                        <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                          {ver.createdAt.slice(0, 19).replace('T', ' ')} · sha256={ver.contentHash.slice(0, 10)}
                        </div>
                      </div>
                      {ver.versionNumber !== activeDetail.app.publishedVersionNumber ? (
                        <Button
                          data-agent-confirm="true"
                          data-testid={`studio-rollback-v${ver.versionNumber}`}
                          disabled={rollbackMutation.isPending}
                          onClick={() => rollbackMutation.mutate(ver.versionNumber)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <RotateCcwIcon aria-hidden="true" className="size-3" />
                          <span>{zh ? '回滚到此版' : 'Rollback'}</span>
                        </Button>
                      ) : null}
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right Live Preview Column */}
        <div className="flex min-h-0 flex-col overflow-hidden bg-muted/10">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-3 py-1.5 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <EyeIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>{zh ? '实时交互预览' : 'Live Preview'}</span>
            </div>
            <div className="flex items-center gap-1">
              {(parsedManifest?.pages ?? []).map((p, idx) => (
                <Button
                  key={p.id}
                  onClick={() => setPreviewPageIdx(idx)}
                  size="xs"
                  type="button"
                  variant={idx === previewPageIdx ? 'secondary' : 'ghost'}
                >
                  {p.title}
                </Button>
              ))}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="space-y-4">
              {previewPage?.blocks.map(block => (
                <HostNativeAppBlock
                  block={block}
                  ctx={{
                    appId,
                    workspaceId: session.actor.workspaceId,
                    epoch: session.actor.epoch,
                    roleCode: session.actor.roleCode,
                    locale,
                    compiledBundleHtml: effectivePreviewBundleHtml,
                    capabilities: parsedManifest?.capabilities ?? activeDetail.manifest.capabilities,
                    platformAvailability: activeDetail.platformAvailability,
                    effectiveAllowedOperations: activeDetail.validation.effectiveAllowedOperations,
                    queryResults: previewBatchQuery.data?.results ?? {},
                    queriesLoading: previewBatchQuery.isLoading,
                    onNavigateWorkspace,
                    onOpenAssistant: onOpenAssistantWithPrompt,
                    onReadPlaybook: () => undefined,
                  }}
                  key={block.id}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
