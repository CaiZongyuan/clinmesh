import { SliceMarkup, SliceOverlay } from './slice-markup.tsx'
import { liverAtlasCatalogSchema } from '@clinmesh/contracts/imaging'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, FileUp, Layers, RotateCw, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { getImagingStudy, getImagingStudyBlock } from '../../shell/api-client.ts'
import { apiGet } from '../../shell/api-transport.ts'
import type { ImagingViewerSource } from '../../shell/plugin-contracts.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { atlasAvailable } from './atlas-volume.ts'
import StudioPanel from './studio-panel.tsx'
import AtlasViewer from './atlas-viewer.tsx'
import { ImagingViewer as ImagingViewerSlot } from './imaging-viewer.tsx'

// This local phantom never enters a patient chart or supplies a report acknowledgement.
function demoCt(): ImagingViewerSource {
  const columns = 176,
    rows = 144
  const frames = Array.from({ length: 100 }, (_, z) => ({
    columns,
    rows,
    pixelSpacingMm: [1, 1] as [number, number],
    positionMm: 125 - z * 1.25,
    blocks: [{ rowStart: 0, rowCount: rows, length: columns * rows * 2 }],
  }))
  return {
    study: {
      studyId: 'sandbox-ct-phantom',
      available: true,
      examCode: 'chest-ct-plain',
      series: [
        {
          frames,
          spatialPreview: true,
          kind: 'frame-stack',
          modality: 'CT',
          valueUnit: 'hu',
          pixelFormat: 'int16',
        },
      ],
    },
    async loadBlock(path, signal) {
      signal.throwIfAborted()
      const z = Number(path.split('/')[3])
      const pixels = new DataView(new ArrayBuffer(columns * rows * 2))
      for (let row = 0; row < rows; row++) {
        const y = row - rows / 2
        for (let col = 0; col < columns; col++) {
          const x = col - columns / 2
          const radius = Math.hypot(x / 76, y / 56)
          const lung = Math.hypot((Math.abs(x) - 32) / 28, y / 39, (z - 50) / 46)
          let hu = radius > 1 ? -1000 : lung < 1 ? -810 : 32
          const rib = radius > 0.86 && radius < 0.91 && Math.abs(((z + (6 * y) / 56 + 13) % 9) - 4) < 1.6
          if (rib || Math.hypot(x, y - 41) < 9 || Math.hypot(x, y + 49) < 6) hu = 745
          if (Math.hypot(x + 32, y - 14, z - 47) < 7) hu = 464
          if (Math.hypot(x - 11, y + 6) < 5) hu = 239
          pixels.setInt16(2 * (row * columns + col), hu, true)
        }
      }
      return new Uint8Array(pixels.buffer)
    },
  }
}

function RecentStudy({ studyId, locale }: { studyId: string; locale: WorkspaceLocale }) {
  const query = useQuery({
    queryKey: ['imaging-space-study', studyId],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => getImagingStudy(studyId, signal),
  })
  const source = useMemo<ImagingViewerSource | undefined>(
    () =>
      query.data?.studyId === studyId
        ? {
            study: query.data,
            loadBlock: (path, signal) => getImagingStudyBlock(studyId, path, signal),
          }
        : undefined,
    [query.data, studyId],
  )
  if (query.isPending) return <p role="status">{locale === 'zh-CN' ? '正在读取检查…' : 'Loading study…'}</p>
  if (!source || query.isError)
    return (
      <p role="alert">
        {locale === 'zh-CN' ? '无法读取最近检查，请从报告重新打开。' : 'Reopen the study from its report.'}
      </p>
    )
  return <ImagingViewerSlot locale={locale} source={source} />
}

type Imported =
  { kind: 'ct'; files: File[]; source: ImagingViewerSource } | { kind: 'pictures'; files: File[] }
async function openFiles(files: File[], signal: AbortSignal): Promise<Imported> {
  if (files.every((file) => ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)))
    return { kind: 'pictures', files }
  const { importCtFiles } = await import('./dicom-import.ts')
  const {
    pixels,
    dimensions: [columns, rows, depth],
    spacing: [dx, dy, dz],
  } = await importCtFiles(files, signal)
  const frameSize = rows * columns * 2
  const frames = Array.from({ length: depth }, (_, i) => ({
    columns,
    rows,
    pixelSpacingMm: [dy, dx] as [number, number],
    positionMm: -i * dz,
    blocks: [{ rowStart: 0, rowCount: rows, length: frameSize }],
  }))
  return {
    kind: 'ct',
    files,
    source: {
      study: {
        studyId: 'local-ct',
        available: true,
        examCode: 'chest-ct-plain',
        series: [
          {
            kind: 'frame-stack',
            modality: 'CT',
            pixelFormat: 'int16',
            valueUnit: 'hu',
            spatialPreview: true,
            frames,
          },
        ],
      },
      async loadBlock(path, signal) {
        signal.throwIfAborted()
        return new Uint8Array(pixels.buffer, Number(path.split('/')[3]) * frameSize, frameSize)
      },
    },
  }
}

function Pictures({ files, zh }: { files: File[]; zh: boolean }) {
  const [index, select] = useState(0)
  const [zoom, scale] = useState(1)
  const [turn, rotate] = useState(0)
  const [contrast, adjust] = useState(100)
  const [invert, flip] = useState(false)
  const [failed, fail] = useState(false)
  const [dimensions, measure] = useState({ index: -1, w: 1, h: 1 })
  const { w, h } = dimensions
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const url = URL.createObjectURL(files[index]!)
    image.current!.src = url
    fail(false)
    return () => URL.revokeObjectURL(url)
  }, [files, index])
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Button size="xs" variant="outline" disabled={!index} onClick={() => select(index - 1)}>
          {zh ? '上一张' : 'Previous'}
        </Button>
        {index + 1} / {files.length}
        <Button
          size="xs"
          variant="outline"
          disabled={index + 1 === files.length}
          onClick={() => select(index + 1)}
        >
          {zh ? '下一张' : 'Next'}
        </Button>
        <Button size="xs" variant="outline" onClick={() => scale(Math.min(4, zoom + 0.25))}>
          {zh ? '放大' : 'Zoom in'}
        </Button>
        <Button size="xs" variant="outline" onClick={() => scale(Math.max(0.5, zoom - 0.25))}>
          {zh ? '缩小' : 'Zoom out'}
        </Button>
        <Button size="xs" variant="outline" onClick={() => rotate((turn + 90) % 360)}>
          <RotateCw />
          {zh ? '旋转' : 'Rotate'}
        </Button>
        <Button size="xs" variant="outline" aria-pressed={invert} onClick={() => flip(!invert)}>
          {zh ? '反相' : 'Invert'}
        </Button>
        <label className="flex items-center gap-2">
          {zh ? '对比度' : 'Contrast'}
          <Input
            type="range"
            className="w-28"
            min={25}
            max={250}
            value={contrast}
            onChange={(e) => adjust(Number(e.target.value))}
          />
        </label>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            scale(1)
            rotate(0)
            flip(false)
            adjust(100)
          }}
        >
          {zh ? '复位' : 'Reset'}
        </Button>
      </div>
      <div
        className="relative flex min-h-80 flex-1 items-center justify-center overflow-auto rounded-lg bg-black [container-type:size]"
        data-agent-hidden=""
      >
        <div
          className="relative shrink-0"
          style={{
            width: 'min(100cqw,' + (100 * w) / h + 'cqh)',
            height: 'min(100cqh,' + (100 * h) / w + 'cqw)',
            transform: 'rotate(' + turn + 'deg) scale(' + zoom + ')',
          }}
        >
          <img
            alt={zh ? '本地图像' : 'Local image'}
            ref={image}
            onError={() => fail(true)}
            onLoad={({ currentTarget }) =>
              measure({ index, w: currentTarget.naturalWidth, h: currentTarget.naturalHeight })
            }
            className="h-full w-full"
            style={{ filter: 'contrast(' + contrast + '%) invert(' + Number(invert) + ')' }}
          />
          {index === dimensions.index && !failed && (
            <SliceOverlay slice={'picture-' + index} width={w} height={h} />
          )}
        </div>
        {failed && (
          <p role="alert" className="absolute text-white">
            {zh ? '无法解码图像' : 'Cannot decode image'}
          </p>
        )}
      </div>
    </>
  )
}

export default function ImagingWorkspace({
  locale,
  sandbox,
  studyId,
}: {
  locale: WorkspaceLocale
  sandbox: boolean
  studyId?: string | undefined
}) {
  const zh = locale === 'zh-CN'
  const [studio, showStudio] = useState(false)
  const [selected, select] = useState<string | undefined>(studyId ? 'recent' : undefined)
  const [imported, setImported] = useState<Imported>()
  const [message, notify] = useState('')
  const [generation, increment] = useState(0)
  const load = useRef<AbortController | undefined>(undefined)
  const input = useRef<HTMLInputElement>(null)
  const catalog = useQuery({
    queryKey: ['liver-atlas-catalog'],
    enabled: sandbox && atlasAvailable,
    queryFn: ({ signal }) => apiGet('/api/sim/v1/liver-atlas/catalog', liverAtlasCatalogSchema, signal),
    retry: false,
    gcTime: 0,
  })
  const choices = catalog.data ?? []
  const current = selected
  const ctFiles = current === 'local' && imported?.kind === 'ct' ? imported.files : undefined
  const entry = choices.find((item) => item.id === current)
  const demo = useMemo(() => (sandbox && current === 'demo' ? demoCt() : undefined), [sandbox, current])
  useEffect(() => () => load.current?.abort(), [])
  function switchTo(key?: string) {
    load.current?.abort()
    notify('')
    select(key)
  }
  async function receive(files: File[]) {
    if (!files.length) return
    const controller = new AbortController()
    load.current?.abort()
    load.current = controller
    notify(zh ? '正在读取影像…' : 'Reading images…')
    try {
      const next = await openFiles(files, controller.signal)
      if (controller.signal.aborted) return
      setImported(next)
      increment((n) => n + 1)
      switchTo('local')
    } catch (error) {
      if (!controller.signal.aborted)
        notify(
          zh && error instanceof Error && error.message.startsWith('请')
            ? error.message
            : zh
              ? '无法打开影像，请检查文件类型与序列。'
              : 'Unsupported file or inconsistent CT series.',
        )
    }
  }
  return (
    <>
      {studio && sandbox && <StudioPanel files={ctFiles} zh={zh} close={() => showStudio(false)} />}
      <section
        className={studio && sandbox ? 'hidden' : 'flex h-full min-h-0 flex-col gap-3 overflow-auto p-4'}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          void receive(Array.from(e.dataTransfer.files))
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => input.current?.click()} data-agent-hidden="">
            <FileUp />
            {zh ? '导入影像' : 'Import images'}
          </Button>
          <Input
            ref={input}
            type="file"
            multiple
            className="hidden"
            data-agent-hidden=""
            accept=".dcm,.dicom,.jpg,.jpeg,.png,.webp,application/dicom"
            onChange={(event) => {
              void receive(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {sandbox && (
            <Button size="sm" variant="outline" data-agent-hidden="" onClick={() => showStudio(true)}>
              <Layers />
              {ctFiles
                ? zh
                  ? '将当前 CT 导入标注工作台'
                  : 'Import CT into Studio'
                : zh
                  ? '完整标注工作台'
                  : 'Annotation Studio'}
            </Button>
          )}
          {imported && (
            <>
              <Button
                size="sm"
                variant="outline"
                aria-pressed={current === 'local'}
                onClick={() => switchTo('local')}
              >
                {zh ? '本地影像' : 'Local images'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label={zh ? '移除本地影像' : 'Close import'}
                onClick={() => {
                  setImported(undefined)
                  if (current === 'local') switchTo()
                }}
              >
                <Trash2 />
              </Button>
            </>
          )}
          {studyId && (
            <Button
              size="sm"
              variant={current === 'recent' ? 'default' : 'outline'}
              onClick={() => switchTo('recent')}
            >
              {zh ? '最近查看的检查' : 'Recent study'}
            </Button>
          )}
          {sandbox && (
            <Button
              size="sm"
              variant={current === 'demo' ? 'default' : 'outline'}
              onClick={() => switchTo('demo')}
            >
              {zh ? '演示 CT · 合成体模' : 'Demo CT · Synthetic phantom'}
            </Button>
          )}
          <span role="status" className="text-xs text-muted-foreground">
            {message ||
              (zh
                ? '拖入图片或整组 DICOM CT · 仅在本页读取'
                : 'Drop pictures or a DICOM CT stack · Local only')}
          </span>
        </div>
        {sandbox && choices.length > 0 && !current && (
          <div className="rounded-xl border bg-card">
            <div className="flex items-center gap-2 p-4">
              <Layers className="size-5 text-primary" />
              <h2 className="text-base font-semibold">{zh ? '研究目录' : 'Study directory'}</h2>
              <span className="text-sm text-muted-foreground">Liver Atlas · TCIA CRLM</span>
            </div>
            <div className="grid grid-cols-[2fr_1fr_1fr_1.5rem] items-center gap-2 border-y bg-muted/60 px-4 py-2 text-xs text-muted-foreground sm:grid-cols-[2fr_1fr_1fr_1fr_1.5rem]">
              <span>{zh ? '教学案例' : 'Case'}</span>
              <span>{zh ? '层数' : 'Slices'}</span>
              <span className="hidden sm:block">{zh ? '图像尺寸' : 'Matrix'}</span>
              <span>{zh ? '层间距' : 'Spacing'}</span>
            </div>
            {choices.map((item) => {
              const label = (zh ? '肝脏案例 ' : 'Liver case ') + item.id.slice(-2)
              return (
                <Button
                  key={item.id}
                  aria-label={label}
                  variant="ghost"
                  className="grid h-12 w-full grid-cols-[2fr_1fr_1fr_1.5rem] gap-2 rounded-none border-b px-4 text-left text-sm tabular-nums last:border-b-0 sm:grid-cols-[2fr_1fr_1fr_1fr_1.5rem]"
                  onClick={() => switchTo(item.id)}
                >
                  <span className="text-primary">{label}</span>
                  <span>{item.shape[0]}</span>
                  <span className="hidden sm:block">
                    {item.shape[2]} × {item.shape[1]}
                  </span>
                  <span>{+item.spacing[2].toFixed(3)} mm</span>
                  <ChevronRight />
                </Button>
              )
            })}
          </div>
        )}
        {sandbox && choices.length > 0 && current && (
          <div className="flex flex-wrap items-center gap-1.5 border-b pb-2">
            <Button size="xs" variant="outline" onClick={() => switchTo()}>
              {zh ? '研究目录' : 'Study directory'}
            </Button>
            <Layers className="size-4" />
            <strong className="mr-2 text-sm">{zh ? '肝脏教学案例' : 'Liver Atlas'}</strong>
            {choices.map((item) => (
              <Button
                key={item.id}
                aria-label={(zh ? '肝脏案例 ' : 'Liver case ') + item.id.slice(-2)}
                size="xs"
                aria-pressed={item.id === current}
                variant={item.id === current ? 'default' : 'outline'}
                onClick={() => switchTo(item.id)}
              >
                {item.id.slice(-2)}
              </Button>
            ))}
          </div>
        )}
        <SliceMarkup
          zh={zh}
          source={current === 'local' ? 'local-' + generation : (entry?.id ?? (demo ? 'demo' : ''))}
        >
          {entry && sandbox ? (
            <AtlasViewer key={entry.id} entry={entry} zh={zh} />
          ) : current === 'local' && imported ? (
            imported.kind === 'ct' ? (
              <ImagingViewerSlot initialSpatial key={generation} locale={locale} source={imported.source} />
            ) : (
              <Pictures key={generation} files={imported.files} zh={zh} />
            )
          ) : demo ? (
            <ImagingViewerSlot initialSpatial locale={locale} source={demo} />
          ) : studyId && current === 'recent' ? (
            <RecentStudy key={studyId} locale={locale} studyId={studyId} />
          ) : choices.length ? null : (
            <p role="status">
              {catalog.isLoading
                ? zh
                  ? '正在读取案例目录…'
                  : 'Loading cases…'
                : zh
                  ? '导入影像，或从报告打开检查后在这里继续阅片。'
                  : 'Import images or open a study from its report.'}
            </p>
          )}
        </SliceMarkup>
      </section>
    </>
  )
}
