import { useEffect, useRef, useState } from 'react'
import { Camera, ChevronLeft, FileText, ImageIcon, RefreshCw, X } from 'lucide-react'
import { documentReceiptSchema, patientDocumentsSchema, type DocumentRecognition, type PatientDocuments } from '@clinmesh/contracts/patient-channel'
import { prepare, sameContent, Upload, type UploadDraft } from './upload.tsx'
import { Sheet } from './review.tsx'

type Position = { after: number; order: number }

type Photo = Position & {
  id: string
  clueId?: string | undefined
  batch: string
  file: File
  url: string
  progress: number
  failed?: boolean
  documentId?: string
  recognition?: DocumentRecognition | undefined
  blob?: Blob
}
const endpoint = '/api/patient-channel/documents'
const choices = [
  ['拍照', Camera],
  ['相册', ImageIcon],
  ['文件', FileText],
] as const

export function useAttachments(page: string, dismiss: () => void, after: number, phase?: string, clues: { title: string; clueId?: string | undefined }[] = []) {
  const [selected, select] = useState('')
  const available = clues.filter(item => item.clueId)
  const clueId = available.find(item => item.clueId === selected)?.clueId
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<PatientDocuments>()
  const draft = useRef<UploadDraft>({})
  const listing = useRef<AbortController | undefined>(undefined)
  const sequence = useRef(0)
  const [submitted, setSubmitted] = useState<Position & { title: string; id: string }>()
  const [photos, setPhotos] = useState<Photo[]>([])
  const [index, show] = useState<number>()
  const [error, setError] = useState(false)
  const urls = useRef(new Set<string>())
  const pending = useRef(new Set<XMLHttpRequest>())
  const camera = useRef<HTMLInputElement>(null)
  const current = index === undefined ? undefined : photos[index]
  const headers = { 'X-Patient-Page': page }
  useEffect(() => {
    const handles = urls.current,
      requests = pending.current
    return () => {
      listing.current?.abort()
      for (const request of requests) request.abort()
      for (const url of handles) URL.revokeObjectURL(url)
      handles.clear()
    }
  }, [])
  useEffect(() => {
    if (open) void refresh()
  }, [open, phase])
  function close() {
    select('')
    listing.current?.abort()
    draft.current.target = undefined
    setOpen(false)
    show(undefined)
  }
  function upload() {
    setOpen(true)
    setError(false)
    setData(undefined)
  }
  async function refresh() {
    listing.current?.abort()
    const controller = new AbortController()
    listing.current = controller
    try {
      const response = await fetch(endpoint, { headers, cache: 'no-store', signal: controller.signal })
      const next = patientDocumentsSchema.parse(await response.json())
      if (!controller.signal.aborted) setData(next)
    } catch {
      if (!controller.signal.aborted) {
        setData(undefined)
        setError(true)
      }
    }
  }
  function patch(id: string, change: Partial<Photo>) {
    setPhotos((rows) => rows.map((row) => (row.id === id ? { ...row, ...change } : row)))
  }
  async function send(row: Photo) {
    patch(row.id, { failed: false, progress: 0 })
    const fail = () => patch(row.id, { failed: true })
    try {
      const blob = row.blob ?? (await prepare(row.file))
      if (!urls.current.has(row.url)) return
      patch(row.id, { blob })
      const xhr = new XMLHttpRequest()
      pending.current.add(xhr)
      xhr.open('POST', endpoint)
      xhr.timeout = 60000
      xhr.setRequestHeader('X-Patient-Page', page)
      if (row.clueId) xhr.setRequestHeader('X-Previsit-Clue', row.clueId)
      xhr.setRequestHeader('Idempotency-Key', row.id)
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) patch(row.id, { progress: Math.min(99, Math.floor((100 * e.loaded) / e.total)) })
      }
      xhr.onerror = xhr.ontimeout = fail
      xhr.onloadend = () => pending.current.delete(xhr)
      xhr.responseType = 'json'
      xhr.onload = () => {
        const result = documentReceiptSchema.safeParse(xhr.response)
        if (xhr.status !== 200 || !result.success) return fail()
        patch(row.id, { progress: 100, documentId: result.data.documentId, recognition: result.data.recognition })
      }
      xhr.send(blob)
    } catch {
      fail()
    }
  }
  function forget(row: Photo) {
    urls.current.delete(row.url)
    URL.revokeObjectURL(row.url)
    setPhotos((rows) => rows.filter((item) => item.id !== row.id))
  }
  function replaced(id: string) {
    const original = photos.find(photo => photo.documentId === id)
    if (original) forget(original)
    if (submitted?.id === id) setSubmitted(undefined)
  }
  async function remove(row: Photo) {
    if (row.documentId) {
      try {
        const response = await fetch(endpoint + '/' + row.documentId + '/withdraw', { method: 'POST', headers })
        if (!response.ok) throw new Error()
        documentReceiptSchema.parse(await response.json())
      } catch {
        setError(true)
        return false
      }
    }
    forget(row)
    return true
  }
  async function add(files: File[], position?: number) {
    if (files.length === 1 && files[0] && position === undefined) {
      for (const previous of photos) {
        if (previous.failed && (await sameContent(previous.file, files[0]))) {
          close()
          void send(previous)
          return
        }
      }
    }
    dismiss()
    const batch = current?.batch ?? crypto.randomUUID()
    const order = current?.order ?? ++sequence.current
    const rows = files.map((file) => {
      const url = URL.createObjectURL(file)
      urls.current.add(url)
      return { file, url, clueId: current?.clueId ?? clueId, batch, order, after: current?.after ?? after, id: crypto.randomUUID(), progress: 0 }
    })
    setPhotos((old) => {
      const next = [...old]
      next.splice(position ?? old.length, 0, ...rows)
      return next
    })
    rows.forEach((row) => void send(row))
    close()
  }
  // 同批尚未传完时保留选择顺序和重试页码，收齐后按识别结果区分资料。
  const unfinished = new Set(photos.filter(row => !row.documentId).map(row => row.batch))
  function groupPages(rows: Photo[], preserveBatch: boolean) {
    const groups = new Map<string, Photo[]>()
    for (const photo of rows) {
      const key = preserveBatch && unfinished.has(photo.batch)
        ? photo.batch
        : JSON.stringify([photo.batch, photo.blob?.type, photo.recognition])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(photo)
    }
    return Array.from(groups.values())
  }
  const groups = groupPages(photos, true)
  const ready = unfinished.size ? groupPages(photos.filter(photo => photo.documentId), false) : groups
  const count = ready.length + Number(!!submitted)
  const preview = (photo: Photo) =>
    photo.file.type.startsWith('image/') ? (
      <img alt={photo.file.name} src={photo.url} />
    ) : (
      <a download={photo.file.name} href={photo.url}>
        {photo.file.name}
      </a>
    )
  const badge = <span className="badge pending">待医生核对</span>
  function report(rows: Photo[], reply: boolean) {
    const first = rows[0]!
    const info = first.recognition
    const pages = rows.length + ' 页'
    return (
      <div key={first.id} className={reply ? 'msg a' : undefined}>
        {reply && <p>{info
          ? `收到了，是${info.source} ${info.date} 的${info.name}，共 ${pages}，会交给医生核对。`
          : first.file.type.startsWith('image/') ? '未能识别，医生会查看原图。' : '未能识别，医生会查看原件。'}</p>}
        <button className="doc" onClick={() => show(photos.indexOf(first))}>
          <FileText />
          {info ? <span>
            <span className="t">外院{info.name}</span>
            <span className="s">{info.source} · {info.date} · {pages}</span>
          </span> : <span>{first.file.name} · {pages}</span>}
          {badge}
        </button>
      </div>
    )
  }
  const documents = count ? (
    <div className="sec">
      <h3>已上传</h3>
      {ready.map(rows => report(rows, false))}
      {submitted && (
        <div className="doc">
          <FileText />
          {submitted.title}
          {badge}
        </div>
      )}
    </div>
  ) : null
  // 以发起上传时已显示的对话轮数定位，避免设备时钟与演练时钟混用。
  const entries = groups.map(rows => {
    const first = rows[0]!
    return { order: first.order, after: first.after, node: (
      <div key={first.id}>
        <div className="msg p">
          <div className="up">
            {rows.map((row, i) => (
              <div key={row.id} className={row.failed ? 'uf failed' : 'uf'}>
                <button className="ph" aria-label={'查看第 ' + (i + 1) + ' 页'} onClick={() => show(photos.indexOf(row))}>
                  {preview(row)}
                </button>
                {row.failed ? (
                  <button className="retry" onClick={() => void send(row)}>
                    未传上 <RefreshCw size={14} />
                    重试第 {i + 1} 页
                  </button>
                ) : row.documentId ? (
                  <div>第 {i + 1} 页</div>
                ) : (
                  <div>
                    <progress max={100} value={row.progress} />
                    {row.progress}%
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
        {!unfinished.has(first.batch) && report(rows, true)}
      </div>
    ) }
  })
  if (submitted) entries.push({ ...submitted, node: (
    <div className="doc" key={submitted.id}><FileText />{submitted.title}{badge}</div>
  ) })
  const thread = new Map<number, React.ReactNode[]>()
  for (const entry of entries.sort((a, b) => a.order - b.order)) {
    if (!thread.has(entry.after)) thread.set(entry.after, [])
    thread.get(entry.after)!.push(entry.node)
  }
  const pages = groups.find(rows => current && rows.includes(current)) ?? []
  const overlay = current ? (
    <div className="viewer" role="dialog" aria-label="资料详情">
      <div className="vh">
        <button aria-label="返回" onClick={() => show(undefined)}>
          <ChevronLeft />
        </button>
        {current.file.name}
        {current.documentId && badge}
      </div>
      <div className="vb">{preview(current)}</div>
      <div className="dots">
        {pages.map((photo, i) => (
          <button key={photo.id} aria-label={'第 ' + (i + 1) + ' 页'} aria-pressed={current === photo} onClick={() => show(photos.indexOf(photo))} />
        ))}
      </div>
      {error && <p role="alert">资料状态已变化</p>}
      <div className="vf">
        <input
          hidden
          type="file"
          ref={camera}
          capture="environment"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.item(0)
            if (file && (await remove(current))) await add([file], index)
          }}
        />
        <button className="btn" disabled={!current.failed && !current.documentId} onClick={() => camera.current?.click()}>
          <Camera />
          重新拍
        </button>
        <button
          className="btn"
          disabled={!current.failed && !current.documentId}
          data-agent-confirm=""
          onClick={async () => {
            if (await remove(current)) show(undefined)
          }}
        >
          <X />
          删除
        </button>
      </div>
    </div>
  ) : open ? (
    <Sheet title="补充资料" close={close}>
      {!!available.length && (
        <label className="sec">对应哪份提过的资料？
          <select value={clueId ?? ''} onChange={event => select(event.target.value)}>
            <option value="">其他资料或不确定</option>
            {available.map((item, index) => (
              <option key={item.clueId} value={item.clueId}>{index + 1} · {item.title}</option>
            ))}
          </select>
        </label>
      )}
      <div className="pick">
        {choices.map(([label, Icon]) => (
          <label key={label}>
            <Icon />
            {label}
            <input
              hidden
              type="file"
              aria-label={label}
              multiple={label !== '拍照'}
              capture={label === '拍照' ? 'environment' : undefined}
              accept={label === '文件' ? 'application/pdf,image/*' : 'image/*'}
              onChange={(e) => {
                if (e.target.files?.length) void add(Array.from(e.target.files))
              }}
            />
          </label>
        ))}
      </div>
      {!data?.replaceable && documents}
      {data && <Upload clueId={clueId} page={page} data={data} draft={draft.current} refresh={refresh} onMaterial={material => {
        select('')
        setSubmitted({ ...material, after, order: ++sequence.current })
      }}
        onSupplement={replaced} />}
      {error && <p role="alert">资料暂时不可用</p>}
    </Sheet>
  ) : null
  return { upload, overlay, thread, documents, count, active: !!current || open }
}
