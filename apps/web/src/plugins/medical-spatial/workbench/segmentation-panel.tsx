import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Progress } from '@clinmesh/ui/components/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Slider } from '@clinmesh/ui/components/slider'
import {
  AlertTriangleIcon,
  CheckIcon,
  CrosshairIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  LoaderCircleIcon,
  PencilIcon,
  PlusIcon,
  Redo2Icon,
  SaveIcon,
  SendIcon,
  SparklesIcon,
  Undo2Icon,
  WandSparklesIcon,
} from 'lucide-react'
import { useState } from 'react'
import type { MprSegmentOverlay } from '../components/mpr-viewport.tsx'
import type { CoreComponentsResult, CoreDraftSummary, CoreSegmentSummary } from '../core/core-client.ts'
import type { ArtifactRef, Vec3 } from '../core/mpr-geometry.ts'

export interface SegmentationPanelProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly readOnly: boolean
  readonly activeSegmentationRef: ArtifactRef | null
  readonly activeDraft: CoreDraftSummary | null
  readonly editCount: number
  readonly pendingEdits: number
  readonly segments: readonly CoreSegmentSummary[]
  readonly overlays: readonly MprSegmentOverlay[]
  readonly activeSegmentId: string | null
  readonly busyAction: string | null
  readonly errorMessage: string | null
  readonly canCreateBlank: boolean
  readonly onCreateBlankSegmentation: (label: string) => void
  readonly onOpenDraft: () => void
  readonly onSelectSegment: (segmentId: string) => void
  readonly onToggleSegmentVisible: (segmentId: string) => void
  readonly onChangeSegmentOpacity: (segmentId: string, opacity: number) => void
  readonly onRenameSegment: (segmentId: string, nextLabel: string) => void
  readonly onUndo: () => void
  readonly onRedo: () => void
  readonly onCompactCheckpoint: () => void
  readonly onRequestSubmitReview?: (() => void) | undefined
  readonly onOpenAiSheet?: (() => void) | undefined
  readonly exportAllowed?: boolean | undefined
  readonly onExportSegNifti?: (() => void) | undefined
  readonly onExportSegDicom?: (() => void) | undefined
  readonly crosshairLps?: Vec3 | null | undefined
  readonly componentsReport?: CoreComponentsResult | null | undefined
  readonly onRunMorphology?: ((operation: 'dilate' | 'erode' | 'open' | 'close' | 'fillHoles', radiusMm: number) => void) | undefined
  readonly onRunFilterIslands?: ((mode: 'keep-largest' | 'keep-top-k' | 'min-volume-mm3', value: number) => void) | undefined
  readonly onRunInterpolate?: (() => void) | undefined
  readonly onRunRegionGrow?: ((params: { readonly lower: number; readonly upper: number; readonly maxRadiusMm: number; readonly maxGrowthVoxels: number }) => void) | undefined
  readonly onRunComponents?: (() => void) | undefined
  readonly onJumpToLps?: ((pointLps: Vec3) => void) | undefined
  readonly p1ProgressPct?: number | null | undefined
  readonly p1StageText?: string | null | undefined
  readonly onCancelP1Op?: (() => void) | undefined
}

function parseFiniteNumber(raw: string, fallback: number): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return fallback
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : fallback
}

export function SegmentationPanel({
  locale,
  readOnly,
  activeSegmentationRef,
  activeDraft,
  editCount,
  pendingEdits,
  segments,
  overlays,
  activeSegmentId,
  busyAction,
  errorMessage,
  canCreateBlank,
  onCreateBlankSegmentation,
  onOpenDraft,
  onSelectSegment,
  onToggleSegmentVisible,
  onChangeSegmentOpacity,
  onRenameSegment,
  onUndo,
  onRedo,
  onCompactCheckpoint,
  onRequestSubmitReview,
  onOpenAiSheet,
  exportAllowed = false,
  onExportSegNifti,
  onExportSegDicom,
  crosshairLps = null,
  componentsReport = null,
  onRunMorphology,
  onRunFilterIslands,
  onRunInterpolate,
  onRunRegionGrow,
  onRunComponents,
  onJumpToLps,
  p1ProgressPct = null,
  p1StageText = null,
  onCancelP1Op,
}: SegmentationPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [newLabel, setNewLabel] = useState('Target_Lesion')
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [morphOp, setMorphOp] = useState<'dilate' | 'erode' | 'open' | 'close' | 'fillHoles'>('close')
  const [morphRadiusMm, setMorphRadiusMm] = useState('2')
  const [islandMode, setIslandMode] = useState<'keep-largest' | 'keep-top-k' | 'min-volume-mm3'>('keep-largest')
  const [islandValue, setIslandValue] = useState('2')
  const [growLower, setGrowLower] = useState('-200')
  const [growUpper, setGrowUpper] = useState('200')
  const [growMaxRadius, setGrowMaxRadius] = useState('25')
  const [growMaxVoxels, setGrowMaxVoxels] = useState('50000')

  const overlayById = new Map(overlays.map(item => [item.id, item]))

  return (
    <div className="space-y-3 text-xs" data-testid="ms-segmentation-panel">
      {/* Header status */}
      <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {zh ? '分割与草稿修订' : 'Segmentation & Draft'}
          </span>
          {activeSegmentationRef ? (
            <Badge className="font-mono text-[10px]" variant="outline">
              {activeSegmentationRef.id}@{activeSegmentationRef.revision}
            </Badge>
          ) : (
            <Badge variant="secondary">{zh ? '未挂载分割' : 'None'}</Badge>
          )}
        </div>

        {activeDraft ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <Badge variant={editCount > 0 ? 'warning' : 'secondary'}>
              {editCount > 0
                ? (zh ? `草稿中 · ${editCount} 次编辑` : `Draft · ${editCount} edits`)
                : (zh ? '草稿已开启' : 'Draft open')}
            </Badge>
            {pendingEdits > 0 ? (
              <span className="inline-flex items-center gap-1 text-info">
                <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                <span>{zh ? `同步中 (${pendingEdits})` : `Syncing (${pendingEdits})`}</span>
              </span>
            ) : null}
          </div>
        ) : null}

        {!readOnly ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {activeSegmentationRef && !activeDraft ? (
              <Button
                agentResponsibility
                data-testid="ms-open-draft-btn"
                disabled={busyAction !== null}
                onClick={onOpenDraft}
                size="xs"
                type="button"
                variant="outline"
              >
                <PencilIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '开启草稿编辑' : 'Open Draft'}</span>
              </Button>
            ) : null}

            {activeDraft ? (
              <>
                <Button
                  agentResponsibility
                  aria-label={zh ? '撤销一步' : 'Undo'}
                  data-testid="ms-draft-undo-btn"
                  disabled={busyAction !== null || pendingEdits > 0}
                  onClick={onUndo}
                  size="xs"
                  title={zh ? '撤销 (Undo)' : 'Undo'}
                  type="button"
                  variant="outline"
                >
                  <Undo2Icon aria-hidden="true" className="size-3" />
                  <span>{zh ? '撤销' : 'Undo'}</span>
                </Button>
                <Button
                  agentResponsibility
                  aria-label={zh ? '重做一步' : 'Redo'}
                  data-testid="ms-draft-redo-btn"
                  disabled={busyAction !== null || pendingEdits > 0}
                  onClick={onRedo}
                  size="xs"
                  title={zh ? '重做 (Redo)' : 'Redo'}
                  type="button"
                  variant="outline"
                >
                  <Redo2Icon aria-hidden="true" className="size-3" />
                  <span>{zh ? '重做' : 'Redo'}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="ms-draft-compact-btn"
                  disabled={busyAction !== null || pendingEdits > 0}
                  onClick={onCompactCheckpoint}
                  size="xs"
                  title={zh ? '保存紧凑修订检查点' : 'Compact revision checkpoint'}
                  type="button"
                  variant="secondary"
                >
                  <SaveIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '保存修订' : 'Checkpoint'}</span>
                </Button>
                {onRequestSubmitReview ? (
                  <Button
                    data-testid="ms-draft-goto-review-btn"
                    disabled={busyAction !== null || pendingEdits > 0}
                    onClick={onRequestSubmitReview}
                    size="xs"
                    type="button"
                  >
                    <SendIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '提交审核' : 'Submit Review'}</span>
                  </Button>
                ) : null}
              </>
            ) : null}

            {onOpenAiSheet ? (
              <Button
                data-testid="ms-open-ai-seg-btn"
                onClick={onOpenAiSheet}
                size="xs"
                type="button"
                variant="outline"
              >
                <SparklesIcon aria-hidden="true" className="size-3 text-info" />
                <span>{zh ? 'AI 自动分割' : 'AI Auto-Seg'}</span>
              </Button>
            ) : null}
          </div>
        ) : null}

        {!readOnly && activeSegmentationRef && (onExportSegNifti || onExportSegDicom) ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-2">
            {onExportSegNifti ? (
              <Button
                agentResponsibility
                data-testid="ms-export-seg-nifti-btn"
                disabled={!exportAllowed || busyAction !== null || segments.length === 0}
                onClick={onExportSegNifti}
                size="xs"
                title={exportAllowed ? (zh ? '导出 NIfTI (.nii.gz) 掩膜' : 'Export NIfTI mask') : (zh ? '本机导出策略受限' : 'Export restricted')}
                type="button"
                variant="ghost"
              >
                <DownloadIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '导出 NIfTI' : 'NIfTI'}</span>
              </Button>
            ) : null}
            {onExportSegDicom ? (
              <Button
                agentResponsibility
                data-testid="ms-export-seg-dicom-btn"
                disabled={!exportAllowed || busyAction !== null || segments.length === 0}
                onClick={onExportSegDicom}
                size="xs"
                title={exportAllowed ? (zh ? '导出标准 DICOM BINARY SEG (.seg.dcm)' : 'Export DICOM SEG') : (zh ? '本机导出策略受限' : 'Export restricted')}
                type="button"
                variant="ghost"
              >
                <DownloadIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '导出 DICOM SEG' : 'DICOM SEG'}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Create blank editable segmentation when none exists or researcher wants a fresh one */}
      {!readOnly ? (
        <div className="space-y-1.5 rounded-md border p-2.5">
          <div className="font-medium text-foreground">
            {zh ? '新建空白分割图层' : 'New Blank Segmentation'}
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              aria-label={zh ? '新分割标签名称' : 'New segment label'}
              className="h-7 flex-1 text-xs"
              data-testid="ms-new-seg-label-input"
              onChange={e => setNewLabel(e.target.value)}
              placeholder={zh ? '如：Target_Lesion / Lung_Nodule' : 'e.g. Target_Lesion / Lung_Nodule'}
              value={newLabel}
            />
            <Button
              agentResponsibility
              data-testid="ms-create-blank-seg-btn"
              disabled={!canCreateBlank || busyAction !== null || newLabel.trim().length === 0}
              onClick={() => onCreateBlankSegmentation(newLabel.trim())}
              size="xs"
              type="button"
              variant="outline"
            >
              {busyAction === 'create-blank' ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <PlusIcon aria-hidden="true" className="size-3" />
              )}
              <span>{zh ? '新建' : 'Create'}</span>
            </Button>
          </div>
        </div>
      ) : null}

      {errorMessage !== null ? (
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Segment layers list */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>{zh ? `分割对象图层 (${segments.length})` : `Segments (${segments.length})`}</span>
          {!readOnly && activeSegmentId ? (
            <span className="text-info">{zh ? '选择顶部笔刷/多边形/剪刀涂抹' : 'Use top brush/polygon/scissors'}</span>
          ) : null}
        </div>

        {segments.length === 0 ? (
          <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
            {zh
              ? '当前尚无分割图层。可点击上方「新建」创建空白图层，或导入 NIfTI / DICOM SEG 掩膜。'
              : 'No segment layers yet. Create a blank layer or import a NIfTI/SEG mask.'}
          </p>
        ) : (
          <div className="space-y-1.5">
            {segments.map(seg => {
              const overlay = overlayById.get(seg.segmentId)
              const rgb = overlay?.colorRgb ?? ([56, 189, 248] as const)
              const isActive = activeSegmentId === seg.segmentId
              const visible = overlay?.visible ?? true
              const opacityPct = Math.round((overlay?.opacity ?? 1) * 100)
              const isRenaming = editingSegmentId === seg.segmentId

              return (
                <div
                  className={isActive
                    ? 'space-y-2 rounded-md border border-info bg-accent/30 p-2'
                    : 'space-y-2 rounded-md border bg-background p-2'}
                  data-testid={`ms-segment-row-${seg.segmentId}`}
                  key={seg.segmentId}
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-3 shrink-0 rounded-full border border-border"
                      style={{ backgroundColor: `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})` }}
                    />
                    {isRenaming ? (
                      <div className="flex min-w-0 flex-1 items-center gap-1">
                        <Input
                          aria-label={zh ? '重命名标签' : 'Rename segment'}
                          className="h-6 flex-1 text-xs"
                          onChange={e => setRenameDraft(e.target.value)}
                          value={renameDraft}
                        />
                        <Button
                          agentResponsibility
                          aria-label={zh ? '保存名称' : 'Save label'}
                          onClick={() => {
                            if (renameDraft.trim().length > 0) {
                              onRenameSegment(seg.segmentId, renameDraft.trim())
                            }
                            setEditingSegmentId(null)
                          }}
                          size="icon-xs"
                          type="button"
                          variant="secondary"
                        >
                          <CheckIcon aria-hidden="true" className="size-3" />
                        </Button>
                      </div>
                    ) : (
                      <Button
                        className="h-auto min-w-0 flex-1 justify-start truncate px-1 py-0.5 text-left text-xs font-medium"
                        onClick={() => onSelectSegment(seg.segmentId)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <span className="truncate">{seg.label}</span>
                      </Button>
                    )}

                    {!readOnly && activeDraft && !isRenaming ? (
                      <Button
                        aria-label={zh ? `重命名 ${seg.label}` : `Rename ${seg.label}`}
                        onClick={() => {
                          setEditingSegmentId(seg.segmentId)
                          setRenameDraft(seg.label)
                        }}
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                      >
                        <PencilIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                      </Button>
                    ) : null}

                    <Button
                      aria-label={visible ? (zh ? '隐藏图层' : 'Hide layer') : (zh ? '显示图层' : 'Show layer')}
                      onClick={() => onToggleSegmentVisible(seg.segmentId)}
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      {visible ? (
                        <EyeIcon aria-hidden="true" className="size-3.5 text-foreground" />
                      ) : (
                        <EyeOffIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      )}
                    </Button>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                    <span data-testid={`ms-segment-volume-${seg.segmentId}`}>
                      {seg.volumeMl.toFixed(2)} mL · {seg.voxelCount.toLocaleString()} vox
                    </span>
                    <div className="flex w-24 items-center gap-1">
                      <Slider
                        max={100}
                        min={10}
                        onValueChange={(v) => {
                          const num = Array.isArray(v) ? v[0] : v
                          if (typeof num === 'number') onChangeSegmentOpacity(seg.segmentId, num / 100)
                        }}
                        step={5}
                        thumbLabel={zh ? '图层不透明度' : 'Segment opacity'}
                        value={opacityPct}
                      />
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Deterministic 3D Segmentation Post-Processing Operators */}
      {!readOnly && activeSegmentationRef && activeSegmentId && (
        onRunMorphology || onRunFilterIslands || onRunInterpolate || onRunRegionGrow || onRunComponents
      ) ? (
        <div className="space-y-2.5 border-t pt-3" data-testid="ms-p1-seg-ops-section">
          <div className="flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 font-semibold text-foreground">
              <WandSparklesIcon aria-hidden="true" className="size-3.5 text-info" />
              <span>{zh ? '三维分割后处理' : '3D Post-Processing'}</span>
            </span>
          </div>

          {p1ProgressPct !== null ? (
            <div className="space-y-1 rounded-md border bg-muted/30 p-2" data-testid="ms-p1-progress-bar">
              <div className="flex items-center justify-between gap-1.5 text-[11px]">
                <span className="inline-flex min-w-0 items-center gap-1 truncate text-foreground">
                  <LoaderCircleIcon aria-hidden="true" className="size-3 shrink-0 animate-spin text-info" />
                  <span className="truncate">{p1StageText ?? (zh ? '正在执行三维分割算子…' : 'Running 3D operator…')}</span>
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <span className="font-mono text-[10px] text-muted-foreground tabular-nums">{p1ProgressPct}%</span>
                  {onCancelP1Op ? (
                    <Button data-testid="ms-p1-cancel-btn" onClick={onCancelP1Op} size="xs" type="button" variant="ghost">
                      {zh ? '取消' : 'Cancel'}
                    </Button>
                  ) : null}
                </div>
              </div>
              <Progress value={p1ProgressPct} />
            </div>
          ) : null}

          {onRunMorphology ? (
            <div className="space-y-1.5 rounded-md border bg-muted/15 p-2">
              <div className="text-[11px] font-medium text-foreground">{zh ? '形态学（物理 mm）' : 'Morphology (mm)'}</div>
              <div className="flex items-center gap-1">
                <Select onValueChange={v => { if (v === 'dilate' || v === 'erode' || v === 'open' || v === 'close' || v === 'fillHoles') setMorphOp(v) }} value={morphOp}>
                  <SelectTrigger aria-label={zh ? '形态学操作' : 'Morphology operation'} className="h-7 flex-1 text-xs" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="close">{zh ? '闭运算 (Close)' : 'Close'}</SelectItem>
                    <SelectItem value="open">{zh ? '开运算 (Open)' : 'Open'}</SelectItem>
                    <SelectItem value="dilate">{zh ? '膨胀 (Dilate)' : 'Dilate'}</SelectItem>
                    <SelectItem value="erode">{zh ? '腐蚀 (Erode)' : 'Erode'}</SelectItem>
                    <SelectItem value="fillHoles">{zh ? '空洞填充 (Fill Holes)' : 'Fill Holes'}</SelectItem>
                  </SelectContent>
                </Select>
                {morphOp !== 'fillHoles' ? (
                  <Input
                    aria-label={zh ? '半径 (mm)' : 'Radius (mm)'}
                    className="h-7 w-14 font-mono text-xs"
                    data-testid="ms-morph-radius-input"
                    onChange={e => setMorphRadiusMm(e.target.value)}
                    value={morphRadiusMm}
                  />
                ) : null}
                <Button
                  agentResponsibility
                  data-testid="ms-morph-run-btn"
                  disabled={busyAction !== null || pendingEdits > 0}
                  onClick={() => onRunMorphology(morphOp, Math.max(0.2, parseFiniteNumber(morphRadiusMm, 2)))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <span>{zh ? '应用' : 'Run'}</span>
                </Button>
              </div>
            </div>
          ) : null}

          {onRunFilterIslands ? (
            <div className="space-y-1.5 rounded-md border bg-muted/15 p-2">
              <div className="text-[11px] font-medium text-foreground">{zh ? '连通岛屿过滤' : 'Filter Islands'}</div>
              <div className="flex items-center gap-1">
                <Select onValueChange={v => { if (v === 'keep-largest' || v === 'keep-top-k' || v === 'min-volume-mm3') setIslandMode(v) }} value={islandMode}>
                  <SelectTrigger aria-label={zh ? '岛屿过滤模式' : 'Island mode'} className="h-7 flex-1 text-xs" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="keep-largest">{zh ? '仅留最大连通块' : 'Keep Largest'}</SelectItem>
                    <SelectItem value="keep-top-k">{zh ? '保留前 K 块' : 'Keep Top-K'}</SelectItem>
                    <SelectItem value="min-volume-mm3">{zh ? '最小体积 (mm³)' : 'Min Volume (mm³)'}</SelectItem>
                  </SelectContent>
                </Select>
                {islandMode !== 'keep-largest' ? (
                  <Input
                    aria-label={zh ? '岛屿阈值' : 'Island value'}
                    className="h-7 w-14 font-mono text-xs"
                    onChange={e => setIslandValue(e.target.value)}
                    value={islandValue}
                  />
                ) : null}
                <Button
                  agentResponsibility
                  data-testid="ms-islands-run-btn"
                  disabled={busyAction !== null || pendingEdits > 0}
                  onClick={() => onRunFilterIslands(islandMode, Math.max(0.1, parseFiniteNumber(islandValue, 2)))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <span>{zh ? '过滤' : 'Filter'}</span>
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            {onRunInterpolate ? (
              <Button
                agentResponsibility
                data-testid="ms-interpolate-run-btn"
                disabled={busyAction !== null || pendingEdits > 0}
                onClick={onRunInterpolate}
                size="xs"
                type="button"
                variant="outline"
              >
                <span>{zh ? '层间形态插值' : 'Interpolate Slices'}</span>
              </Button>
            ) : null}
            {onRunComponents ? (
              <Button
                agentResponsibility
                data-testid="ms-components-run-btn"
                disabled={busyAction !== null || pendingEdits > 0}
                onClick={onRunComponents}
                size="xs"
                type="button"
                variant="outline"
              >
                <span>{zh ? '连通域分析' : 'Components'}</span>
              </Button>
            ) : null}
          </div>

          {onRunRegionGrow ? (
            <div className="space-y-1.5 rounded-md border bg-muted/15 p-2">
              <div className="flex items-center justify-between gap-1 text-[11px]">
                <span className="font-medium text-foreground">{zh ? '有界区域生长（十字种子）' : 'Bounded Region Grow'}</span>
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {crosshairLps ? `${crosshairLps[0].toFixed(0)},${crosshairLps[1].toFixed(0)},${crosshairLps[2].toFixed(0)}` : '—'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1">
                <Input
                  aria-label={zh ? '灰度下限' : 'Lower threshold'}
                  className="h-7 font-mono text-[11px]"
                  onChange={e => setGrowLower(e.target.value)}
                  placeholder="Min"
                  value={growLower}
                />
                <Input
                  aria-label={zh ? '灰度上限' : 'Upper threshold'}
                  className="h-7 font-mono text-[11px]"
                  onChange={e => setGrowUpper(e.target.value)}
                  placeholder="Max"
                  value={growUpper}
                />
                <Input
                  aria-label={zh ? '最大半径 (mm)' : 'Max radius (mm)'}
                  className="h-7 font-mono text-[11px]"
                  onChange={e => setGrowMaxRadius(e.target.value)}
                  placeholder="R mm"
                  value={growMaxRadius}
                />
                <Input
                  aria-label={zh ? '熔断体素上限' : 'Max voxels fuse'}
                  className="h-7 font-mono text-[11px]"
                  onChange={e => setGrowMaxVoxels(e.target.value)}
                  placeholder="Max vox"
                  value={growMaxVoxels}
                />
              </div>
              <Button
                agentResponsibility
                className="w-full"
                data-testid="ms-region-grow-run-btn"
                disabled={busyAction !== null || pendingEdits > 0 || !crosshairLps}
                onClick={() => {
                  const lowerVal = parseFiniteNumber(growLower, -200)
                  const upperVal = parseFiniteNumber(growUpper, 200)
                  onRunRegionGrow({
                    lower: Math.min(lowerVal, upperVal),
                    upper: Math.max(lowerVal, upperVal),
                    maxRadiusMm: Math.max(1, parseFiniteNumber(growMaxRadius, 25)),
                    maxGrowthVoxels: Math.max(10, Math.round(parseFiniteNumber(growMaxVoxels, 50000))),
                  })
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                <span>{zh ? '从十字定位点生长' : 'Grow from Crosshair'}</span>
              </Button>
            </div>
          ) : null}

          {componentsReport && componentsReport.components.length > 0 ? (
            <div className="space-y-1 rounded-md border p-2" data-testid="ms-components-report">
              <div className="text-[11px] font-medium text-foreground">
                {zh ? `连通分量 (${componentsReport.filteredComponentCount} / ${componentsReport.totalComponentCount})` : `Components (${componentsReport.filteredComponentCount})`}
              </div>
              {componentsReport.components.slice(0, 6).map(comp => (
                <div className="flex items-center justify-between gap-1 text-[10px] font-mono text-muted-foreground tabular-nums" key={comp.componentId}>
                  <span>#{comp.rank} · {comp.volumeMl.toFixed(2)} mL ({comp.voxelCount})</span>
                  {onJumpToLps ? (
                    <Button
                      aria-label={zh ? `定位至连通块 ${comp.rank}` : `Locate component ${comp.rank}`}
                      onClick={() => onJumpToLps(comp.centroidLPS)}
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      <CrosshairIcon aria-hidden="true" className="size-3" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
