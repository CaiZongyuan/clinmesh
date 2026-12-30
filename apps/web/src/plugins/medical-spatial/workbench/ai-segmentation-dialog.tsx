import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Progress } from '@clinmesh/ui/components/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Switch } from '@clinmesh/ui/components/switch'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangleIcon, CpuIcon, LoaderCircleIcon, SparklesIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MedicalSpatialCoreClient } from '../core/core-client.ts'
import type { ArtifactRef } from '../core/mpr-geometry.ts'

export interface AiSegmentationDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: 'zh-CN' | 'en-US'
  readonly client: MedicalSpatialCoreClient
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly onCompleted: (segmentationRef: ArtifactRef, summary: string) => void
}

export function AiSegmentationDialog({
  open,
  onOpenChange,
  locale,
  client,
  projectId,
  volumeRef,
  onCompleted,
}: AiSegmentationDialogProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [selectedModelId, setSelectedModelId] = useState('')
  const [selectedBackend, setSelectedBackend] = useState<string>('')
  const [device, setDevice] = useState<'auto' | 'gpu' | 'cpu'>('auto')
  const [autoReconstruct3d, setAutoReconstruct3d] = useState(false)
  const [outputName, setOutputName] = useState('')
  const [running, setRunning] = useState(false)
  const [progressPct, setProgressPct] = useState(0)
  const [stageText, setStageText] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const activeJobIdRef = useRef<string | null>(null)

  const modelsQuery = useQuery({
    queryKey: ['ms-ai-models', client.basePath],
    queryFn: ({ signal }) => client.listAiModels(signal),
    enabled: open,
    retry: false,
  })

  const aiState = modelsQuery.data

  useEffect(() => {
    if (!aiState) return
    setSelectedModelId(prev => prev || aiState.config.defaultModelId || aiState.models[0]?.id || '')
    setSelectedBackend(prev => prev || aiState.config.backend || aiState.backends.find(b => b.available)?.id || 'heuristic-smoke')
    setDevice(aiState.config.device)
    setAutoReconstruct3d(aiState.config.autoReconstruct3d)
  }, [aiState])

  const handleCancel = useCallback(() => {
    abortRef.current?.abort()
    if (activeJobIdRef.current) {
      void client.cancelJob(activeJobIdRef.current).catch(() => undefined)
      activeJobIdRef.current = null
    }
    setRunning(false)
    setStageText(null)
  }, [client])

  const handleRun = useCallback(async () => {
    if (!selectedModelId) return
    setRunning(true)
    setErrorMsg(null)
    setProgressPct(10)
    setStageText(zh ? '正在提交本地 AI 自动分割任务…' : 'Submitting local AI segmentation job…')
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const result = await client.runAiSegmentation({
        projectId,
        volume: volumeRef,
        modelId: selectedModelId,
        backend: selectedBackend || undefined,
        device,
        autoReconstruct3d,
        name: outputName.trim() || undefined,
        signal: controller.signal,
        onJobId: (jobId) => {
          activeJobIdRef.current = jobId
        },
        onJobProgress: (snap) => {
          const rawPct = typeof snap.progress === 'number'
            ? (snap.progress > 1 ? snap.progress : snap.progress * 100)
            : 55
          const p = Math.max(15, Math.min(98, Math.round(rawPct)))
          setProgressPct(p)
          setStageText(snap.stage ? `${zh ? '推理阶段' : 'Stage'}: ${snap.stage}` : (zh ? '本地模型推理与掩膜生成中…' : 'Running local inference…'))
        },
      })
      setProgressPct(100)
      if (!result.segmentation) {
        throw new Error(zh ? 'AI 分割未返回有效分割结果。' : 'AI segmentation did not return a segmentation artifact.')
      }
      onCompleted(
        result.segmentation,
        zh
          ? `已完成「${result.displayName}」自动分割（${result.nonEmptySegmentCount}/${result.segmentCount} 个非空目标，${result.deviceUsed}）`
          : `Completed "${result.displayName}" (${result.nonEmptySegmentCount}/${result.segmentCount} segments on ${result.deviceUsed})`,
      )
      onOpenChange(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMsg(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setRunning(false)
      activeJobIdRef.current = null
    }
  }, [autoReconstruct3d, client, device, onCompleted, onOpenChange, outputName, projectId, selectedBackend, selectedModelId, volumeRef, zh])

  return (
    <Dialog onOpenChange={(next) => { if (!running) onOpenChange(next) }} open={open} pending={running}>
      <DialogContent className="max-w-lg" data-testid="ms-ai-segmentation-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SparklesIcon aria-hidden="true" className="size-4 text-info" />
            <span>{zh ? '本地 AI 自动分割' : 'Local AI Auto-Segmentation'}</span>
          </DialogTitle>
          <DialogDescription>
            {zh
              ? '完全在本机受控计算引擎运行，生成的候选分割自动入库并支持后续手工笔刷精修与人工审核。'
              : 'Runs locally inside the isolated Core engine; predictions publish as candidate segmentations for manual refinement and review.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 overflow-y-auto px-4 py-3 text-xs">
          {modelsQuery.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-muted-foreground">
              <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
              <span>{zh ? '正在查询本地模型清单与算力环境…' : 'Loading local AI model catalog…'}</span>
            </div>
          ) : modelsQuery.isError ? (
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">
                {modelsQuery.error instanceof Error ? modelsQuery.error.message : String(modelsQuery.error)}
              </AlertDescription>
            </Alert>
          ) : aiState ? (
            <>
              {/* Runtime hardware summary */}
              <div className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/25 p-2.5 text-[11px]">
                <CpuIcon aria-hidden="true" className="size-3.5 text-info" />
                <Badge variant={aiState.runtime.cudaAvailable ? 'success' : 'secondary'}>
                  {aiState.runtime.cudaAvailable
                    ? (aiState.runtime.gpuName ?? 'CUDA GPU')
                    : (zh ? 'CPU 模式' : 'CPU Mode')}
                </Badge>
                <Badge variant={aiState.runtime.totalsegmentatorInstalled ? 'success' : 'outline'}>
                  {aiState.runtime.totalsegmentatorInstalled
                    ? 'TotalSegmentator 就绪'
                    : (zh ? 'TotalSegmentator 未安装' : 'TotalSegmentator not installed')}
                </Badge>
              </div>

              <div className="space-y-1">
                <Label>{zh ? '选择分割模型预设' : 'Model preset'}</Label>
                <Select onValueChange={v => { if (v) setSelectedModelId(v) }} value={selectedModelId}>
                  <SelectTrigger className="w-full" data-testid="ms-ai-model-select" size="sm">
                    <SelectValue placeholder={zh ? '选择模型' : 'Select model'} />
                  </SelectTrigger>
                  <SelectContent>
                    {aiState.models.filter(m => m.enabled).map(model => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.displayName} ({model.modality} · {model.organLabel})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>{zh ? '推理后端' : 'Inference backend'}</Label>
                  <Select onValueChange={v => { if (v) setSelectedBackend(v) }} value={selectedBackend}>
                    <SelectTrigger className="w-full" data-testid="ms-ai-backend-select" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {aiState.backends.map(b => (
                        <SelectItem key={b.id} value={b.id}>
                          {b.label}{b.available ? '' : (zh ? '（未就绪）' : ' (unavailable)')}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>{zh ? '计算设备' : 'Compute device'}</Label>
                  <Select
                    onValueChange={v => {
                      if (v === 'auto' || v === 'gpu' || v === 'cpu') setDevice(v)
                    }}
                    value={device}
                  >
                    <SelectTrigger className="w-full" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{zh ? '自动选择（GPU 优先）' : 'Auto (GPU first)'}</SelectItem>
                      <SelectItem value="gpu">GPU (CUDA)</SelectItem>
                      <SelectItem value="cpu">CPU</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="ms-ai-seg-name">{zh ? '候选标注集名称（可选）' : 'Candidate name (optional)'}</Label>
                <Input
                  id="ms-ai-seg-name"
                  onChange={e => setOutputName(e.target.value)}
                  placeholder={zh ? '留空自动按模型命名' : 'Auto-named if empty'}
                  value={outputName}
                />
              </div>

              <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
                <div>
                  <div className="font-medium text-foreground">{zh ? '完成后自动重建 3D 表面' : 'Auto-reconstruct 3D surfaces'}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {zh ? '对非空预测目标自动生成 VTK 正式 3D 表面网格。' : 'Build formal VTK 3D meshes for predicted targets.'}
                  </div>
                </div>
                <Switch
                  aria-label={zh ? '完成后自动重建 3D 表面' : 'Auto reconstruct 3D surfaces'}
                  checked={autoReconstruct3d}
                  data-testid="ms-ai-auto-3d-switch"
                  onCheckedChange={setAutoReconstruct3d}
                />
              </div>
            </>
          ) : null}

          {running ? (
            <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-foreground">
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
                  <span>{stageText ?? (zh ? '推理中…' : 'Running…')}</span>
                </span>
                <span className="font-mono text-muted-foreground tabular-nums">{progressPct}%</span>
              </div>
              <Progress value={progressPct} />
            </div>
          ) : null}

          {errorMsg !== null ? (
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">{errorMsg}</AlertDescription>
            </Alert>
          ) : null}
        </div>

        <DialogFooter>
          {running ? (
            <Button onClick={handleCancel} size="sm" type="button" variant="outline">
              {zh ? '取消推理' : 'Cancel'}
            </Button>
          ) : (
            <Button onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
              {zh ? '关闭' : 'Close'}
            </Button>
          )}
          <Button
            agentResponsibility
            data-testid="ms-ai-run-submit-btn"
            disabled={running || !selectedModelId || modelsQuery.isLoading}
            onClick={() => void handleRun()}
            size="sm"
            type="button"
          >
            <SparklesIcon aria-hidden="true" className="size-3.5" />
            <span>{running ? (zh ? '分割推理中…' : 'Running…') : (zh ? '开始 AI 分割' : 'Run AI Segmentation')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
