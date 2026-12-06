import type {
  ResearchAppDraftHandoffResponse,
  ResearchBundleArchiveResponse,
  ResearchOpenArtifactHandoffResponse,
} from '@clinmesh/contracts/research-studio'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import {
  AppWindowIcon,
  DownloadIcon,
  FileCode2Icon,
  FileJsonIcon,
  LockIcon,
  PackageCheckIcon,
  SparklesIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { ResearchLocale } from './source-config-sheet.tsx'

const PREFERRED_FILE_ORDER: readonly string[] = [
  'study.json',
  'dataset.lock.json',
  'analysis.py',
  'pyproject.toml',
  'uv.lock',
  'outputs/metrics.json',
  'outputs/summary.md',
  'outputs/openui-report.json',
  'verification.json',
  'manifest.json',
]

function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export interface BundleInspectorDrawerProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: ResearchLocale
  readonly archive: ResearchBundleArchiveResponse | null
  readonly loading: boolean
  readonly errorMessage: string | null
  readonly appDraftHandoff: ResearchAppDraftHandoffResponse | null
  readonly openArtifactHandoff: ResearchOpenArtifactHandoffResponse | null
  readonly handingOffAppDraft: boolean
  readonly handingOffOpenArtifact: boolean
  readonly onHandoffAppDraft: () => void
  readonly onHandoffOpenArtifact: () => void
  readonly onNavigate?: ((path: string) => void) | undefined
}

export function BundleInspectorDrawer({
  open,
  onOpenChange,
  locale,
  archive,
  loading,
  errorMessage,
  appDraftHandoff,
  openArtifactHandoff,
  handingOffAppDraft,
  handingOffOpenArtifact,
  onHandoffAppDraft,
  onHandoffOpenArtifact,
  onNavigate,
}: BundleInspectorDrawerProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const availableFiles = useMemo(
    () =>
      archive
        ? [
            ...PREFERRED_FILE_ORDER.filter(path => archive.files[path] !== undefined),
            ...Object.keys(archive.files).filter(path => !PREFERRED_FILE_ORDER.includes(path)),
          ]
        : [],
    [archive],
  )
  const [selectedFile, setSelectedFile] = useState<string>('analysis.py')

  useEffect(() => {
    if (availableFiles.length === 0) return
    if (!availableFiles.includes(selectedFile)) {
      setSelectedFile(availableFiles.includes('analysis.py') ? 'analysis.py' : availableFiles[0]!)
    }
  }, [availableFiles, selectedFile])

  const handleDownloadFullBundle = () => {
    if (!archive) return
    const filename = `${archive.manifest.bundleAssetId}-${archive.manifest.bundleVersion}.research-bundle.json`
    triggerFileDownload(filename, `${JSON.stringify(archive, null, 2)}\n`, 'application/json;charset=utf-8')
  }

  const handleDownloadAnalysisScript = () => {
    if (!archive) return
    const script = archive.files['analysis.py'] ?? ''
    const filename = `${archive.manifest.bundleAssetId}-analysis.py`
    triggerFileDownload(filename, script, 'text/x-python;charset=utf-8')
  }

  const selectedEntry = archive?.manifest.files.find(f => f.path === selectedFile)

  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetContent
        className="flex w-full flex-col overflow-y-auto sm:max-w-2xl!"
        data-testid="bundle-inspector-drawer"
        side="right"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle className="flex items-center gap-2">
              <PackageCheckIcon aria-hidden="true" className="size-4 text-primary" />
              <span>{zh ? '不可变 Research Bundle 只读检查器' : 'Immutable Research Bundle Inspector'}</span>
            </SheetTitle>
            <Badge variant="success">
              <LockIcon aria-hidden="true" className="size-3" />
              <span>packKind: research-bundle</span>
            </Badge>
          </div>
          <SheetDescription className="text-xs">
            {zh
              ? '此复现包已通过 Layer 1 确定性硬门禁并按内容寻址归档于 Zone 2 BlobStore 与 Data Catalog，跨 Epoch 不可变且只读。'
              : 'Verified by Layer 1 deterministic hard gates and archived immutably in Zone 2 BlobStore & Data Catalog across Epoch resets.'}
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-1 flex-col gap-4 px-4 pb-4">
          {loading ? (
            <div className="rounded-md border border-border bg-muted/40 p-4 text-xs text-muted-foreground">
              {zh ? '正在校验并加载不可变 Research Bundle 文件完整性…' : 'Verifying and loading immutable Research Bundle…'}
            </div>
          ) : null}

          {errorMessage ? (
            <Alert variant="destructive">
              <AlertTitle>{zh ? '复现包加载失败' : 'Failed to load bundle'}</AlertTitle>
              <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          {archive ? (
            <>
              {/* Bundle Metadata Summary */}
              <div className="grid grid-cols-1 gap-2 rounded-md border border-border bg-muted/30 p-3 text-xs sm:grid-cols-2">
                <div>
                  <span className="text-muted-foreground">{zh ? '资产标识：' : 'Asset Ref: '}</span>
                  <span className="font-mono font-medium" data-testid="bundle-drawer-asset-ref">
                    {archive.manifest.bundleAssetId}@{archive.manifest.bundleVersion}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">{zh ? '研究设计：' : 'Study Design: '}</span>
                  <span className="font-medium">{archive.manifest.studyDesign}</span>
                </div>
                <div className="sm:col-span-2">
                  <span className="text-muted-foreground">{zh ? '复现指标 SHA-256：' : 'Reproducibility SHA-256: '}</span>
                  <span className="font-mono text-[11px]" data-testid="bundle-drawer-repro-hash">
                    {archive.manifest.reproducibilityHash}
                  </span>
                </div>
                <div className="sm:col-span-2">
                  <span className="text-muted-foreground">{zh ? '归档内容 SHA-256：' : 'Bundle SHA-256: '}</span>
                  <span className="font-mono text-[11px]">{archive.manifest.bundleSha256}</span>
                </div>
              </div>

              {/* Action Bar: Download + Optional Handoffs */}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="download-research-bundle-json-btn"
                  onClick={handleDownloadFullBundle}
                  size="sm"
                  type="button"
                  variant="default"
                >
                  <DownloadIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '下载复现包 JSON' : 'Download Bundle JSON'}</span>
                </Button>
                <Button
                  data-testid="download-research-analysis-py-btn"
                  onClick={handleDownloadAnalysisScript}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <FileCode2Icon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '下载 analysis.py' : 'Download analysis.py'}</span>
                </Button>
                <Button
                  data-testid="handoff-open-artifact-btn"
                  disabled={handingOffOpenArtifact}
                  onClick={onHandoffOpenArtifact}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <SparklesIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '发送到 Open Artifact 工作室' : 'Send to Open Artifact'}</span>
                </Button>
                <Button
                  data-testid="handoff-app-draft-btn"
                  disabled={handingOffAppDraft}
                  onClick={onHandoffAppDraft}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <AppWindowIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '转化为 /apps 专病应用' : 'Convert to /apps Draft'}</span>
                </Button>
              </div>

              {/* Handoff Previews */}
              {openArtifactHandoff ? (
                <Alert data-testid="open-artifact-handoff-preview">
                  <SparklesIcon aria-hidden="true" />
                  <AlertTitle>
                    {zh ? 'Open Artifact 只读报告载荷已生成' : 'Open Artifact Handoff Ready'}
                  </AlertTitle>
                  <AlertDescription className="flex flex-col gap-1.5 text-xs">
                    <span>{openArtifactHandoff.promptSummary}</span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">{openArtifactHandoff.schemaVersion}</Badge>
                      {onNavigate ? (
                        <Button
                          onClick={() => onNavigate('/agents')}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {zh ? '前往 /agents 工作室' : 'Open /agents'}
                        </Button>
                      ) : null}
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}

              {appDraftHandoff ? (
                <Alert data-testid="app-draft-handoff-preview">
                  <AppWindowIcon aria-hidden="true" />
                  <AlertTitle>
                    {zh ? '/apps 专病看板只读草稿已生成' : '/apps Draft Handoff Ready'}
                  </AlertTitle>
                  <AlertDescription className="flex flex-col gap-1.5 text-xs">
                    <span>
                      {appDraftHandoff.title}（slug: <code className="font-mono">{appDraftHandoff.suggestedSlug}</code>）
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">{appDraftHandoff.schemaVersion}</Badge>
                      {onNavigate ? (
                        <Button
                          onClick={() => onNavigate('/apps')}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {zh ? '前往 /apps 平台' : 'Open /apps'}
                        </Button>
                      ) : null}
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}

              <Separator />

              {/* Read-Only File Tabs */}
              <Tabs
                onValueChange={(value) => {
                  if (value !== null) setSelectedFile(value)
                }}
                value={selectedFile}
              >
                <TabsList className="flex h-auto! w-full flex-wrap justify-start gap-1 p-1.5">
                  {availableFiles.map(filePath => (
                    <TabsTrigger
                      className="h-auto! flex-none px-2 py-1 text-xs"
                      data-testid={`bundle-file-tab-${filePath.replace(/[^a-zA-Z0-9]+/g, '-')}`}
                      key={filePath}
                      value={filePath}
                    >
                      <FileJsonIcon aria-hidden="true" className="size-3" />
                      <span>{filePath}</span>
                    </TabsTrigger>
                  ))}
                </TabsList>

                {availableFiles.map(filePath => (
                  <TabsContent className="mt-2" key={filePath} value={filePath}>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="font-mono">{filePath}</span>
                      {selectedEntry && selectedEntry.path === filePath ? (
                        <span className="font-mono tabular-nums">
                          {selectedEntry.byteLength} B · sha256:{selectedEntry.sha256.slice(0, 12)}
                        </span>
                      ) : null}
                    </div>
                    <pre
                      className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed text-foreground"
                      data-testid="bundle-file-content-pre"
                    >
                      {archive.files[filePath] ?? ''}
                    </pre>
                  </TabsContent>
                ))}
              </Tabs>
            </>
          ) : null}
        </div>

        <SheetFooter className="border-t border-border px-4 py-3">
          <Button onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
            {zh ? '关闭' : 'Close'}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
