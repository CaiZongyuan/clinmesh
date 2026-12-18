import { useEffect, useRef, useState } from 'react'
import { Camera, ChevronLeft, FileText, ImageIcon, RefreshCw, X } from 'lucide-react'
import { documentReceiptSchema, patientDocumentsSchema, type DocumentRecognition, type PatientDocuments } from '@clinmesh/contracts/patient-channel'
import { prepare, sameContent, Upload, type UploadDraft } from './upload.tsx'
import { Sheet } from './review.tsx'

type Photo = {
  id: string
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

export function useAttachments(page: string, dismiss: () => void, phase?: string) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<PatientDocuments>()
  const draft = useRef<UploadDraft>({})
  const listing = useRef<AbortController | undefined>(undefined)
  const [submitted, setSubmitted] = useState<{ title: string; id: string }>()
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
    const rows = files.map((file) => {
      const url = URL.createObjectURL(file)
      urls.current.add(url)
      return { file, url, batch, id: crypto.randomUUID(), progress: 0 }
    })
    setPhotos((old) => {
      const next = [...old]
      next.splice(position ?? old.length, 0, ...rows)
      return next
    })
    rows.forEach((row) => void send(row))
    close()
  }
  const groups = new Map<string, Photo[]>()
  photos.forEach(photo => {
    if (!photo.documentId) return
    const key = JSON.stringify([photo.batch, photo.blob?.type, photo.recognition])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(photo)
  })
  const count = groups.size + Number(!!submitted)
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
      {Array.from(groups.values(), rows => report(rows, false))}
      {submitted && (
        <div className="doc">
          <FileText />
          {submitted.title}
          {badge}
        </div>
      )}
    </div>
  ) : null
  const thread = (
    <>
      {photos.length > 0 && (
        <div className="msg p">
          <div className="up">
            {photos.map((row, i) => (
              <div key={row.id} className={row.failed ? 'uf failed' : 'uf'}>
                <button className="ph" aria-label={'查看第 ' + (i + 1) + ' 页'} onClick={() => show(i)}>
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
      )}
      {!open && photos.every((photo) => photo.documentId) && <>
        {Array.from(groups.values(), rows => report(rows, true))}
        {submitted && <div className="doc"><FileText />{submitted.title}{badge}</div>}
      </>}
    </>
  )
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
        {photos.map((photo, i) => (
          <button key={photo.id} aria-label={'第 ' + (i + 1) + ' 页'} aria-pressed={index === i} onClick={() => show(i)} />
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
      {data && <Upload page={page} data={data} draft={draft.current} refresh={refresh} onMaterial={setSubmitted}
        onSupplement={replaced} />}
      {error && <p role="alert">资料暂时不可用</p>}
    </Sheet>
  ) : null
  return { upload, overlay, thread, documents, count, active: !!current || open }
}
