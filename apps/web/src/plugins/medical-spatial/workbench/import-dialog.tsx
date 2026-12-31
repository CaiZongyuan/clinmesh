import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { FileDropzone } from '@clinmesh/ui/components/file-input'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Progress } from '@clinmesh/ui/components/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { AlertTriangleIcon, LoaderCircleIcon, UploadIcon } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { CoreArtifactSummary, MedicalSpatialCoreClient } from '../core/core-client.ts'
import type { ArtifactRef } from '../core/mpr-geometry.ts'

export interface ImportImagingDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: 'zh-CN' | 'en-US'
  readonly client: MedicalSpatialCoreClient
  readonly projectId: string
  readonly volumeArtifacts: readonly CoreArtifactSummary[]
  readonly defaultReferenceVolume?: ArtifactRef | null | undefined
  readonly onImported: (result: {
    readonly volumeRef?: ArtifactRef | null | undefined
    readonly segmentationRef?: ArtifactRef | null | undefined
  }) => void
}

type ImportKind = 'dicom' | 'nifti-volume' | 'mask'

export function ImportImagingDialog({
  open,
  onOpenChange,
  locale,
  client,
  projectId,
  volumeArtifacts,
  defaultReferenceVolume,
  onImported,
}: ImportImagingDialogProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [kind, setKind] = useState<ImportKind>('nifti-volume')
  const [files, setFiles] = useState<File[]>([])
  const [displayName, setDisplayName] = useState('')
  const [modality, setModality] = useState('CT')
  const [segmentLabel, setSegmentLabel] = useState('Target_Lesion')
  const [refVolumeKey, setRefVolumeKey] = useState<string>(() => {
    if (defaultReferenceVolume) return `${defaultReferenceVolume.id}@${defaultReferenceVolume.revision}`
    const first = volumeArtifacts[0]
    return first ? `${first.pinnedRef.id}@${first.pinnedRef.revision}` : ''
  })
  const [busy, setBusy] = useState(false)
  const [progressPct, setProgressPct] = useState(0)
  const [stageText, setStageText] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const activeJobIdRef = useRef<string | null>(null)

  const resetForm = useCallback(() => {
    setFiles([])
    setDisplayName('')
    setProgressPct(0)
    setStageText(null)
    setErrorMsg(null)
    activeJobIdRef.current = null
  }, [])

  const handleCancel = useCallback(() => {
    abortRef.current?.abort()
    if (activeJobIdRef.current) {
      void client.cancelJob(activeJobIdRef.current).catch(() => undefined)
      activeJobIdRef.current = null
    }
    setBusy(false)
    setStageText(null)
  }, [client])

  const handleSubmit = useCallback(async () => {
    if (files.length === 0) {
      setErrorMsg(zh ? '请先选择要导入的影像文件。' : 'Select imaging files to import first.')
      return
    }
    setBusy(true)
    setErrorMsg(null)
    setProgressPct(5)
    const controller = new AbortController()
    abortRef.current = controller

    try {
      if (kind === 'dicom') {
        setStageText(zh ? `正在准备 ${files.length} 个 DICOM 文件…` : `Reading ${files.length} DICOM files…`)
        const payloads = await Promise.all(
          files.map(async file => ({
            name: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
          })),
        )
        const res = await client.importDicomFiles({
          projectId,
          files: payloads,
          studyName: displayName || undefined,
          signal: controller.signal,
          onStageProgress: (staged, total) => {
            setProgressPct(Math.min(55, Math.round((staged / Math.max(1, total)) * 55)))
            setStageText(zh ? `正在上传切片 ${staged} / ${total}…` : `Staging slice ${staged} / ${total}…`)
          },
          onJobId: (jobId) => {
            activeJobIdRef.current = jobId
          },
          onJobProgress: (snap) => {
            const p = typeof snap.progress === 'number' ? Math.round(55 + snap.progress * 45) : 75
            setProgressPct(Math.min(99, p))
            setStageText(snap.stage ? `${zh ? '解析重建' : 'Decoding'}: ${snap.stage}` : (zh ? '正在解析 DICOM 几何并构建三维体素…' : 'Decoding DICOM geometry…'))
          },
        })
        setProgressPct(100)
        onImported({ volumeRef: res.volumeRef })
        resetForm()
        onOpenChange(false)
        return
      }

      if (kind === 'nifti-volume') {
        const file = files[0]!
        setStageText(zh ? `正在上传 ${file.name}…` : `Uploading ${file.name}…`)
        const bytes = new Uint8Array(await file.arrayBuffer())
        setProgressPct(35)
        const res = await client.importNiftiVolume({
          projectId,
          fileName: file.name,
          bytes,
          name: displayName || file.name.replace(/\.nii(\.gz)?$/i, ''),
          modality,
          signal: controller.signal,
          onJobId: (jobId) => {
            activeJobIdRef.current = jobId
          },
          onJobProgress: (snap) => {
            const p = typeof snap.progress === 'number' ? Math.round(40 + snap.progress * 60) : 75
            setProgressPct(Math.min(99, p))
            setStageText(zh ? '正在校准 NIfTI 空间矩阵与体素数据…' : 'Calibrating NIfTI affine & voxels…')
          },
        })
        setProgressPct(100)
        onImported({ volumeRef: res.volumeRef })
        resetForm()
        onOpenChange(false)
        return
      }

      // Mask import (NIfTI mask or DICOM SEG)
      const selectedVol = volumeArtifacts.find(v => `${v.pinnedRef.id}@${v.pinnedRef.revision}` === refVolumeKey)
        ?? volumeArtifacts[0]
      if (!selectedVol) {
        throw new Error(zh ? '当前项目尚无参考体数据，请先导入 CT 或 NIfTI 体数据。' : 'Import a reference volume before importing a mask.')
      }
      const file = files[0]!
      const bytes = new Uint8Array(await file.arrayBuffer())
      setProgressPct(35)
      const isDcm = /\.dcm$/i.test(file.name)
      if (isDcm) {
        setStageText(zh ? '正在导入 DICOM SEG 分割对象…' : 'Importing DICOM SEG…')
        const res = await client.importDicomSeg({
          projectId,
          volume: selectedVol.pinnedRef,
          fileName: file.name,
          bytes,
          name: displayName || file.name,
          signal: controller.signal,
          onJobId: (jobId) => {
            activeJobIdRef.current = jobId
          },
        })
        setProgressPct(100)
        onImported({ volumeRef: selectedVol.pinnedRef, segmentationRef: res.segmentationRef })
      } else {
        setStageText(zh ? '正在导入 NIfTI 掩膜并对齐参考网格…' : 'Importing NIfTI mask…')
        const segId = `seg-${Date.now().toString(36)}`
        const res = await client.importNiftiMask({
          projectId,
          referenceVolume: selectedVol.pinnedRef,
          fileName: file.name,
          bytes,
          segmentId: segId,
          segmentLabel: segmentLabel.trim() || 'Imported_Segment',
          segmentationName: displayName || file.name.replace(/\.nii(\.gz)?$/i, ''),
          signal: controller.signal,
          onJobId: (jobId) => {
            activeJobIdRef.current = jobId
          },
        })
        setProgressPct(100)
        onImported({ volumeRef: selectedVol.pinnedRef, segmentationRef: res.segmentationRef })
      }
      resetForm()
      onOpenChange(false)
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMsg(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setBusy(false)
      activeJobIdRef.current = null
    }
  }, [
    client,
    displayName,
    files,
    kind,
    modality,
    onImported,
    onOpenChange,
    projectId,
    refVolumeKey,
    resetForm,
    segmentLabel,
    volumeArtifacts,
    zh,
  ])

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!busy) {
          if (!next) resetForm()
          onOpenChange(next)
        }
      }}
      open={open}
      pending={busy}
    >
      <DialogContent className="max-w-xl" data-testid="medical-spatial-import-dialog">
        <DialogHeader>
          <DialogTitle>{zh ? '导入影像数据' : 'Import Imaging Data'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '上传的 DICOM / NIfTI 文件仅保存在本机科研工作空间中，不写入临床正式病历库。'
              : 'Uploaded DICOM/NIfTI files are stored locally in the research workspace and never touch clinical records.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 overflow-y-auto px-4 py-3">
          <Tabs
            onValueChange={(next) => {
              if (!busy && (next === 'dicom' || next === 'nifti-volume' || next === 'mask')) {
                setKind(next)
                setFiles([])
                setErrorMsg(null)
              }
            }}
            value={kind}
          >
            <TabsList className="w-full">
              <TabsTrigger value="nifti-volume">{zh ? 'NIfTI 体数据' : 'NIfTI Volume'}</TabsTrigger>
              <TabsTrigger value="dicom">{zh ? 'CT DICOM 序列' : 'CT DICOM Series'}</TabsTrigger>
              <TabsTrigger value="mask">{zh ? '分割掩膜 (NIfTI / SEG)' : 'Mask (NIfTI / SEG)'}</TabsTrigger>
            </TabsList>

            <TabsContent className="space-y-3 pt-3" value="nifti-volume">
              <FileDropzone
                accept=".nii,.nii.gz,.gz"
                buttonLabel={zh ? '选择 .nii / .nii.gz 文件' : 'Select .nii / .nii.gz'}
                hint={zh ? '支持单文件 NIfTI-1 / NIfTI-2 压缩或未压缩体数据' : 'Supports NIfTI-1 / NIfTI-2 volumes'}
                multiple={false}
                onValueChange={next => setFiles([...next])}
                title={zh ? '拖拽 NIfTI 体数据到此处' : 'Drop NIfTI volume here'}
                value={files}
              />
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="ms-import-nifti-name">{zh ? '显示名称（可选）' : 'Display name (optional)'}</Label>
                  <Input
                    data-testid="ms-import-name-input"
                    id="ms-import-nifti-name"
                    onChange={e => setDisplayName(e.target.value)}
                    placeholder={zh ? '如：胸部平扫 CT' : 'e.g. Chest CT'}
                    value={displayName}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{zh ? '影像模态' : 'Modality'}</Label>
                  <Select onValueChange={v => { if (v) setModality(v) }} value={modality}>
                    <SelectTrigger className="w-full" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="CT">CT</SelectItem>
                      <SelectItem value="MR">MR</SelectItem>
                      <SelectItem value="PT">PET</SelectItem>
                      <SelectItem value="OT">{zh ? '其他 (OT)' : 'Other (OT)'}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </TabsContent>

            <TabsContent className="space-y-3 pt-3" value="dicom">
              <FileDropzone
                accept=".dcm,application/dicom"
                buttonLabel={zh ? '选择多个 DICOM 切片' : 'Select DICOM slices'}
                hint={zh ? '请选择同一序列的多张单帧 CT DICOM 文件（至少 2 层）' : 'Select multiple CT DICOM slices from one series (>= 2 slices)'}
                multiple
                onValueChange={next => setFiles([...next])}
                title={zh ? '拖拽 CT DICOM 切片文件到此处' : 'Drop CT DICOM slice files here'}
                value={files}
              />
              <div className="space-y-1">
                <Label htmlFor="ms-import-dcm-name">{zh ? '检查名称（可选）' : 'Study name (optional)'}</Label>
                <Input
                  id="ms-import-dcm-name"
                  onChange={e => setDisplayName(e.target.value)}
                  placeholder={zh ? '留空则沿用 DICOM 元信息' : 'Leave blank to use DICOM metadata'}
                  value={displayName}
                />
              </div>
            </TabsContent>

            <TabsContent className="space-y-3 pt-3" value="mask">
              {volumeArtifacts.length === 0 ? (
                <Alert>
                  <AlertTriangleIcon aria-hidden="true" />
                  <AlertDescription className="text-xs">
                    {zh ? '当前项目尚无体数据，请先导入 NIfTI 或 CT DICOM 体数据后再关联掩膜。' : 'Import a volume first before attaching a mask.'}
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <div className="space-y-1">
                    <Label>{zh ? '绑定参考体数据' : 'Reference volume'}</Label>
                    <Select onValueChange={v => { if (v) setRefVolumeKey(v) }} value={refVolumeKey}>
                      <SelectTrigger className="w-full" size="sm">
                        <SelectValue placeholder={zh ? '选择参考体数据' : 'Select volume'} />
                      </SelectTrigger>
                      <SelectContent>
                        {volumeArtifacts.map(v => {
                          const key = `${v.pinnedRef.id}@${v.pinnedRef.revision}`
                          return (
                            <SelectItem key={key} value={key}>
                              {v.name ?? v.id} ({key})
                            </SelectItem>
                          )
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                  <FileDropzone
                    accept=".nii,.nii.gz,.gz,.dcm"
                    buttonLabel={zh ? '选择掩膜文件' : 'Select mask file'}
                    hint={zh ? '支持与参考体数据同网格的 .nii / .nii.gz 或 DICOM SEG (.dcm)' : 'Supports grid-aligned .nii/.nii.gz or DICOM SEG (.dcm)'}
                    multiple={false}
                    onValueChange={next => setFiles([...next])}
                    title={zh ? '拖拽分割掩膜文件到此处' : 'Drop segmentation mask here'}
                    value={files}
                  />
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="ms-import-seg-label">{zh ? '解剖/病灶标签名' : 'Segment label'}</Label>
                      <Input
                        id="ms-import-seg-label"
                        onChange={e => setSegmentLabel(e.target.value)}
                        placeholder="Target_Lesion"
                        value={segmentLabel}
                      />
                      <p className="text-[11px] text-muted-foreground">
                        {zh ? '建议使用英文/数字标签以兼容审核摘要校验。' : 'Use ASCII alphanumeric labels for review validation compatibility.'}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ms-import-seg-name">{zh ? '标注集名称（可选）' : 'Segmentation name'}</Label>
                      <Input
                        id="ms-import-seg-name"
                        onChange={e => setDisplayName(e.target.value)}
                        value={displayName}
                      />
                    </div>
                  </div>
                </>
              )}
            </TabsContent>
          </Tabs>

          {busy ? (
            <div className="space-y-1.5 rounded-md border bg-muted/30 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-foreground">
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
                  <span>{stageText ?? (zh ? '正在导入…' : 'Importing…')}</span>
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
          {busy ? (
            <Button onClick={handleCancel} size="sm" type="button" variant="outline">
              {zh ? '取消任务' : 'Cancel job'}
            </Button>
          ) : (
            <Button onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
              {zh ? '取消' : 'Cancel'}
            </Button>
          )}
          <Button
            agentResponsibility
            data-testid="ms-import-submit-btn"
            disabled={busy || files.length === 0 || (kind === 'mask' && volumeArtifacts.length === 0)}
            onClick={() => void handleSubmit()}
            size="sm"
            type="button"
          >
            <UploadIcon aria-hidden="true" className="size-3.5" />
            <span>{busy ? (zh ? '正在导入…' : 'Importing…') : (zh ? '开始导入' : 'Import')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
