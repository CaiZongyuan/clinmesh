import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Slider } from '@clinmesh/ui/components/slider'
import {
  AlertTriangleIcon,
  CheckIcon,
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
} from 'lucide-react'
import { useState } from 'react'
import type { MprSegmentOverlay } from '../components/mpr-viewport.tsx'
import type { CoreDraftSummary, CoreSegmentSummary } from '../core/core-client.ts'
import type { ArtifactRef } from '../core/mpr-geometry.ts'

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
}: SegmentationPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [newLabel, setNewLabel] = useState('Target_Lesion')
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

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
    </div>
  )
}
