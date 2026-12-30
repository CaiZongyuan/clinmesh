import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Progress } from '@clinmesh/ui/components/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { AlertTriangleIcon, GitCompareArrowsIcon, LoaderCircleIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  CoreArtifactSummary,
  CoreCompareGridsResult,
  MedicalSpatialCoreClient,
} from '../core/core-client.ts'
import type { ArtifactRef } from '../core/mpr-geometry.ts'

export interface RegistrationDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: 'zh-CN' | 'en-US'
  readonly client: MedicalSpatialCoreClient
  readonly projectId: string
  readonly volumes: readonly CoreArtifactSummary[]
  readonly segmentations: readonly CoreArtifactSummary[]
  readonly registrations: readonly CoreArtifactSummary[]
  readonly defaultFixedVolume?: ArtifactRef | null | undefined
  readonly onCompleted: (summary: string, derived?: { readonly kind: 'volume' | 'segmentation' | 'registration'; readonly ref: ArtifactRef }) => void
}

export function RegistrationDialog({
  open,
  onOpenChange,
  locale,
  client,
  projectId,
  volumes,
  segmentations,
  registrations,
  defaultFixedVolume = null,
  onCompleted,
}: RegistrationDialogProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [tab, setTab] = useState<'register' | 'flirt' | 'resample'>('register')
  const [fixedId, setFixedId] = useState(defaultFixedVolume?.id ?? volumes[0]?.id ?? '')
  const [movingId, setMovingId] = useState(volumes[1]?.id ?? volumes[0]?.id ?? '')
  const [transformType, setTransformType] = useState<'rigid' | 'affine'>('rigid')
  const [regName, setRegName] = useState('')
  const [flirtText, setFlirtText] = useState('1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1')

  const [resampleSourceKey, setResampleSourceKey] = useState(volumes[1]?.id ?? volumes[0]?.id ?? '')
  const [resampleTargetId, setResampleTargetId] = useState(defaultFixedVolume?.id ?? volumes[0]?.id ?? '')
  const [resampleRegId, setResampleRegId] = useState('none')
  const [interpolation, setInterpolation] = useState<'linear' | 'bspline' | 'nearest'>('linear')
  const [resampleName, setResampleName] = useState('')

  const [gridPreview, setGridPreview] = useState<CoreCompareGridsResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [progressPct, setProgressPct] = useState(0)
  const [stageText, setStageText] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const activeJobIdRef = useRef<string | null>(null)

  useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  const handleCancelActiveJob = () => {
    abortRef.current?.abort()
    if (activeJobIdRef.current) {
      void client.cancelJob(activeJobIdRef.current).catch(() => undefined)
      activeJobIdRef.current = null
    }
    setBusy(false)
    setStageText(null)
  }

  const effectiveFixed = volumes.find(v => v.id === fixedId) ?? volumes[0] ?? null
  const effectiveMoving = volumes.find(v => v.id === movingId) ?? volumes[1] ?? volumes[0] ?? null
  const allResampleSources = [...volumes, ...segmentations]
  const effectiveSource = allResampleSources.find(a => a.id === resampleSourceKey) ?? allResampleSources[0] ?? null
  const effectiveTarget = volumes.find(v => v.id === resampleTargetId) ?? volumes[0] ?? null
  const effectiveReg = resampleRegId !== 'none'
    ? (registrations.find(r => r.id === resampleRegId) ?? null)
    : null
  const sourceIsSeg = effectiveSource?.kind === 'segmentation'

  const handleCompareGrids = async () => {
    if (!effectiveFixed || !effectiveMoving) return
    setBusy(true)
    setErrorMessage(null)
    try {
      const cmp = await client.compareSpatialGrids(projectId, effectiveMoving.pinnedRef, effectiveFixed.pinnedRef)
      setGridPreview(cmp)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleRegister = async () => {
    if (!effectiveFixed || !effectiveMoving) return
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setProgressPct(10)
    setStageText(zh ? '正在执行多模态互信息配准…' : 'Running multimodal registration…')
    setErrorMessage(null)
    try {
      const res = await client.registerVolumes({
        projectId,
        fixedVolume: effectiveFixed.pinnedRef,
        movingVolume: effectiveMoving.pinnedRef,
        transformType,
        name: regName.trim() || undefined,
        signal: controller.signal,
        onJobId: (jobId) => { activeJobIdRef.current = jobId },
        onJobProgress: (snap) => {
          if (typeof snap.progress === 'number') setProgressPct(Math.min(95, Math.round(snap.progress * 100)))
          if (snap.stage) setStageText(snap.stage)
        },
      })
      onCompleted(
        zh
          ? `配准完成：${res.registration.id}@${res.registration.revision}（${res.transformType}，迭代 ${res.iterations} 次，逆误差 ${res.inverseRoundTripMaxErrorMm.toExponential(2)} mm）`
          : `Registration completed: ${res.registration.id}@${res.registration.revision}`,
        { kind: 'registration', ref: res.registration },
      )
      onOpenChange(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      activeJobIdRef.current = null
      setBusy(false)
      setStageText(null)
    }
  }

  const handleImportFlirt = async () => {
    if (!effectiveFixed || !effectiveMoving || flirtText.trim().length === 0) return
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setProgressPct(20)
    setStageText(zh ? '正在换算并导入 FLIRT 变换矩阵…' : 'Importing FLIRT matrix…')
    setErrorMessage(null)
    try {
      const res = await client.importFlirtRegistration({
        projectId,
        fixedVolume: effectiveFixed.pinnedRef,
        movingVolume: effectiveMoving.pinnedRef,
        flirtMatrixText: flirtText.trim(),
        transformType,
        name: regName.trim() || undefined,
        signal: controller.signal,
        onJobId: (jobId) => { activeJobIdRef.current = jobId },
        onJobProgress: (snap) => {
          if (typeof snap.progress === 'number') setProgressPct(Math.min(95, Math.round(snap.progress * 100)))
        },
      })
      onCompleted(
        zh
          ? `已导入 FLIRT 变换：${res.registration.id}@${res.registration.revision}（det=${res.determinantMovingToFixed?.toFixed(4) ?? '—'}）`
          : `Imported FLIRT registration: ${res.registration.id}@${res.registration.revision}`,
        { kind: 'registration', ref: res.registration },
      )
      onOpenChange(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      activeJobIdRef.current = null
      setBusy(false)
      setStageText(null)
    }
  }

  const handleResample = async () => {
    if (!effectiveSource || !effectiveTarget) return
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setProgressPct(15)
    setStageText(zh ? '正在执行 LPS 空间重采样…' : 'Resampling onto target grid…')
    setErrorMessage(null)
    try {
      const res = await client.resampleSpatialArtifact({
        projectId,
        source: effectiveSource.pinnedRef,
        targetGridArtifact: effectiveTarget.pinnedRef,
        registration: effectiveReg?.pinnedRef ?? null,
        interpolation: sourceIsSeg ? 'nearest' : interpolation,
        name: resampleName.trim() || undefined,
        signal: controller.signal,
        onJobId: (jobId) => { activeJobIdRef.current = jobId },
        onJobProgress: (snap) => {
          if (typeof snap.progress === 'number') setProgressPct(Math.min(95, Math.round(snap.progress * 100)))
          if (snap.stage) setStageText(snap.stage)
        },
      })
      onCompleted(
        zh
          ? `重采样完成：${res.output.id}@${res.output.revision}（${res.outputKind}）`
          : `Resampled artifact: ${res.output.id}@${res.output.revision}`,
        { kind: res.outputKind, ref: res.output },
      )
      onOpenChange(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      activeJobIdRef.current = null
      setBusy(false)
      setStageText(null)
    }
  }

  return (
    <Dialog onOpenChange={(next) => { if (!busy) onOpenChange(next) }} open={open} pending={busy}>
      <DialogContent className="max-w-lg text-xs" data-testid="ms-registration-dialog">
        <DialogHeader>
          <DialogTitle className="text-sm">
            {zh ? '多模态图像配准与网格重采样' : 'Registration & Grid Resampling'}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {zh
              ? '基于 SimpleITK Mattes 互信息配准、FSL FLIRT .mat 变换导入与 LPS 物理空间重采样，所有变换生成不可变溯源工件。'
              : 'SimpleITK rigid/affine registration, FSL FLIRT matrix import, and deterministic LPS grid resampling.'}
          </DialogDescription>
        </DialogHeader>

        {busy && stageText ? (
          <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5" data-testid="ms-registration-progress">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-foreground">
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
                <span>{stageText}</span>
              </span>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-muted-foreground tabular-nums">{progressPct}%</span>
                <Button data-testid="ms-registration-cancel-btn" onClick={handleCancelActiveJob} size="xs" type="button" variant="ghost">
                  {zh ? '取消' : 'Cancel'}
                </Button>
              </div>
            </div>
            <Progress value={progressPct} />
          </div>
        ) : null}

        {errorMessage !== null ? (
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
          </Alert>
        ) : null}

        <Tabs onValueChange={v => { if (v === 'register' || v === 'flirt' || v === 'resample') setTab(v) }} value={tab}>
          <TabsList className="w-full">
            <TabsTrigger className="text-xs" value="register">{zh ? '互信息配准' : 'Register'}</TabsTrigger>
            <TabsTrigger className="text-xs" value="flirt">{zh ? '导入 FLIRT' : 'Import FLIRT'}</TabsTrigger>
            <TabsTrigger className="text-xs" value="resample">{zh ? '网格重采样' : 'Resample'}</TabsTrigger>
          </TabsList>

          <TabsContent className="space-y-3 pt-2" value="register">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '参考体数据 (Fixed)' : 'Fixed Volume'}</span>
                <Select onValueChange={v => { if (v) setFixedId(v) }} value={effectiveFixed?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? '参考体数据' : 'Fixed volume'} className="h-8 text-xs" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {volumes.map(v => (
                      <SelectItem key={v.id} value={v.id}>{v.name ?? v.id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '浮动体数据 (Moving)' : 'Moving Volume'}</span>
                <Select onValueChange={v => { if (v) setMovingId(v) }} value={effectiveMoving?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? '浮动体数据' : 'Moving volume'} className="h-8 text-xs" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {volumes.map(v => (
                      <SelectItem key={v.id} value={v.id}>{v.name ?? v.id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '变换模型' : 'Transform'}</span>
                <Select onValueChange={v => { if (v === 'rigid' || v === 'affine') setTransformType(v) }} value={transformType}>
                  <SelectTrigger aria-label={zh ? '变换模型' : 'Transform type'} className="h-8 text-xs" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="rigid">{zh ? '刚体 (Rigid Euler3D)' : 'Rigid (Euler3D)'}</SelectItem>
                    <SelectItem value="affine">{zh ? '仿射 (Affine 12-DOF)' : 'Affine (12-DOF)'}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '工件名称（可选）' : 'Name (optional)'}</span>
                <Input
                  aria-label={zh ? '配准工件名称' : 'Registration artifact name'}
                  className="h-8 text-xs"
                  onChange={e => setRegName(e.target.value)}
                  placeholder={zh ? '如：MR_to_CT_Rigid' : 'e.g. MR_to_CT_Rigid'}
                  value={regName}
                />
              </div>
            </div>

            {gridPreview ? (
              <div className="rounded border bg-muted/30 p-2 text-[11px]" data-testid="ms-grid-compare-result">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <Badge variant="outline">{gridPreview.relation}</Badge>
                  <span>{gridPreview.requiresResample ? (zh ? '需要重采样对齐' : 'Requires resample') : (zh ? '网格一致' : 'Grid aligned')}</span>
                </div>
                {gridPreview.explanation ? (
                  <p className="mt-1 text-muted-foreground">{gridPreview.explanation}</p>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                data-testid="ms-compare-grids-btn"
                disabled={busy || !effectiveFixed || !effectiveMoving}
                onClick={() => void handleCompareGrids()}
                size="xs"
                type="button"
                variant="outline"
              >
                <GitCompareArrowsIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '检查网格差异' : 'Compare Grids'}</span>
              </Button>
              <Button
                agentResponsibility
                data-testid="ms-run-register-btn"
                disabled={busy || !effectiveFixed || !effectiveMoving}
                onClick={() => void handleRegister()}
                size="xs"
                type="button"
              >
                {busy ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : null}
                <span>{zh ? '执行配准' : 'Run Registration'}</span>
              </Button>
            </div>
          </TabsContent>

          <TabsContent className="space-y-3 pt-2" value="flirt">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '参考体数据 (-ref)' : 'Fixed (-ref)'}</span>
                <Select onValueChange={v => { if (v) setFixedId(v) }} value={effectiveFixed?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? 'FLIRT 参考体数据' : 'FLIRT fixed volume'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {volumes.map(v => <SelectItem key={v.id} value={v.id}>{v.name ?? v.id}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '浮动体数据 (-in)' : 'Moving (-in)'}</span>
                <Select onValueChange={v => { if (v) setMovingId(v) }} value={effectiveMoving?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? 'FLIRT 浮动体数据' : 'FLIRT moving volume'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {volumes.map(v => <SelectItem key={v.id} value={v.id}>{v.name ?? v.id}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {zh ? 'FSL FLIRT 4×4 .mat 矩阵文本（纯数值，严禁粘贴本机路径）' : 'FSL FLIRT 4x4 .mat text'}
              </span>
              <Textarea
                aria-label={zh ? 'FLIRT 矩阵文本' : 'FLIRT matrix text'}
                className="min-h-24 font-mono text-[11px]"
                data-testid="ms-flirt-matrix-textarea"
                onChange={e => setFlirtText(e.target.value)}
                value={flirtText}
              />
            </div>
            <div className="flex justify-end">
              <Button
                agentResponsibility
                data-testid="ms-import-flirt-btn"
                disabled={busy || !effectiveFixed || !effectiveMoving || flirtText.trim().length === 0}
                onClick={() => void handleImportFlirt()}
                size="xs"
                type="button"
              >
                {busy ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : null}
                <span>{zh ? '导入 FLIRT 变换' : 'Import FLIRT'}</span>
              </Button>
            </div>
          </TabsContent>

          <TabsContent className="space-y-3 pt-2" value="resample">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '待重采样源工件' : 'Source Artifact'}</span>
                <Select onValueChange={v => { if (v) setResampleSourceKey(v) }} value={effectiveSource?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? '待重采样源工件' : 'Resample source artifact'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {allResampleSources.map(a => (
                      <SelectItem key={a.id} value={a.id}>
                        [{a.kind}] {a.name ?? a.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '目标网格参考' : 'Target Grid Volume'}</span>
                <Select onValueChange={v => { if (v) setResampleTargetId(v) }} value={effectiveTarget?.id ?? ''}>
                  <SelectTrigger aria-label={zh ? '目标网格参考体数据' : 'Target grid volume'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {volumes.map(v => <SelectItem key={v.id} value={v.id}>{v.name ?? v.id}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '配准变换（可选）' : 'Registration (optional)'}</span>
                <Select onValueChange={v => { if (v) setResampleRegId(v) }} value={resampleRegId}>
                  <SelectTrigger aria-label={zh ? '配准变换' : 'Registration transform'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{zh ? '无（同坐标系直接重采样）' : 'None (same frame)'}</SelectItem>
                    {registrations.map(r => (
                      <SelectItem key={r.id} value={r.id}>{r.name ?? r.id}@v{r.latestRevision}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">{zh ? '插值方式' : 'Interpolation'}</span>
                <Select
                  disabled={sourceIsSeg}
                  onValueChange={v => { if (v === 'linear' || v === 'bspline' || v === 'nearest') setInterpolation(v) }}
                  value={sourceIsSeg ? 'nearest' : interpolation}
                >
                  <SelectTrigger aria-label={zh ? '重采样插值方式' : 'Resample interpolation'} className="h-8 text-xs" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="linear">{zh ? '三线性 (Linear)' : 'Linear'}</SelectItem>
                    <SelectItem value="bspline">{zh ? 'B 样条 (BSpline)' : 'BSpline'}</SelectItem>
                    <SelectItem value="nearest">{zh ? '最近邻 (Nearest)' : 'Nearest'}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <Input
              aria-label={zh ? '重采样输出工件名称' : 'Resampled output artifact name'}
              className="h-8 text-xs"
              onChange={e => setResampleName(e.target.value)}
              placeholder={zh ? '输出工件名称（可选）' : 'Output name (optional)'}
              value={resampleName}
            />

            <div className="flex justify-end">
              <Button
                agentResponsibility
                data-testid="ms-run-resample-btn"
                disabled={busy || !effectiveSource || !effectiveTarget}
                onClick={() => void handleResample()}
                size="xs"
                type="button"
              >
                {busy ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : null}
                <span>{zh ? '执行重采样' : 'Resample'}</span>
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
