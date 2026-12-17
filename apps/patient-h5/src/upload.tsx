import { Camera, FileText, RefreshCw, ShieldCheck, UploadCloud } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { documentReceiptSchema, patientSessionSchema, type PatientDocuments } from '@clinmesh/contracts/patient-channel'
import { Badge } from '@clinmesh/ui/components/badge'

export async function prepare(file: File): Promise<Blob> {
  if (file.type === 'application/pdf' || (!file.type && /\.pdf$/i.test(file.name))) return file.slice(0, file.size, 'application/pdf')
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type)) throw new Error()
  const image = new Image()
  const url = URL.createObjectURL(file)
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = reject
      image.src = url
    })
    const scale = Math.min(1, 2400 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')!
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(), 'image/jpeg', 0.87))
  } finally { URL.revokeObjectURL(url) }
}

type Target = PatientDocuments['documents'][number]
function targetLabel(item: Target, index: number) {
  return `${item.supplements ? '补件' : '资料'} ${index + 1} · 第 ${item.version} 版 · ${item.documentId.slice(0, 8)}`
}

export type UploadDraft = {
  target?: Target | undefined
  pending?: Map<string, { scope: string; content: string | Blob }>
}

export async function sameContent(left: Blob, right: Blob) {
  if (left.size !== right.size || left.type !== right.type) return false
  const first = new Uint8Array(await left.arrayBuffer())
  const second = new Uint8Array(await right.arrayBuffer())
  return first.every((byte, index) => byte === second[index])
}

function uploadKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  return Array.from(bytes, (byte, index) => ([4, 6, 8, 10].includes(index) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('')
}

const statusLabel: Record<Target['status'], string> = {
  pending: '待核对',
  archived: '已归档',
  expired: '原件已过期',
}

const statusBadgeVariant: Record<Target['status'], 'secondary' | 'outline' | 'destructive'> = {
  pending: 'secondary',
  archived: 'outline',
  expired: 'destructive',
}

export function Upload({ page, data, draft, refresh, camera }: { camera?: boolean; page: string; data: PatientDocuments; draft: UploadDraft; refresh: () => Promise<void> }) {
  const [notice, setNotice] = useState('')
  const [institution, setInstitution] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState(draft.target)
  const [photo, setPhoto] = useState<File>()
  const [pickedName, setPickedName] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  const picker = useRef<HTMLInputElement>(null)
  const targetIndex = data.documents.findIndex(item => item.documentId === target?.documentId && item.version === target.version && item.status === 'pending')
  function changeTarget(next?: Target) {
    if (next && next.documentId === target?.documentId && next.version === target.version) return
    if (picker.current) picker.current.value = ''
    setPhoto(undefined)
    setPickedName('')
    setInstitution('')
    setDate('')
    draft.target = next
    setTarget(next)
    setNotice('')
  }
  useEffect(() => () => request.current?.abort(), [])

  async function submitMaterial() {
    if (busy) return
    setBusy(true)
    setNotice('')
    const controller = new AbortController()
    request.current = controller
    try {
      const response = await fetch('/api/patient-channel/documents/material', {
        headers: { 'X-Patient-Page': page }, method: 'POST', cache: 'no-store', signal: controller.signal,
      })
      if (!response.ok) throw new Error()
      documentReceiptSchema.parse(await response.json())
      if (!controller.signal.aborted) {
        setNotice('随身报告已提交，等待医生核对。')
        await refresh()
      }
    } catch {
      if (!controller.signal.aborted) setNotice('未确认提交，请核对入口后重试。')
    } finally { setBusy(false) }
  }

  async function submit(file?: File, birthDate?: string) {
    if (busy || (!file && !birthDate)) return
    if (target && targetIndex < 0) return
    setBusy(true)
    setNotice('')
    const controller = new AbortController()
    request.current = controller
    try {
      const headers = new Headers({ 'X-Patient-Page': page })
      let body: Blob | string
      let key: string | undefined
      if (file) {
        body = await prepare(file)
        const scope = JSON.stringify([page, target?.documentId, target?.version, body.type, institution.trim(), date])
        if (institution.trim()) headers.set('X-Document-Institution', encodeURIComponent(institution.trim()))
        if (date) headers.set('X-Document-Date', date)
        const pending = draft.pending ??= new Map()
        const content = crypto.subtle
          ? new Uint8Array(await crypto.subtle.digest('SHA-256', await body.arrayBuffer())).join('-') : body
        for (const [candidate, intent] of pending) {
          if (intent.scope !== scope) continue
          if (typeof intent.content === 'string' ? intent.content === content : await sameContent(intent.content, body)) {
            key = candidate
            break
          }
        }
        if (controller.signal.aborted) return
        if (!body.size || (!key && body.size > data.fileBytes)) return setNotice('文件为空或过大，请重新选择。')
        key ??= uploadKey()
        pending.set(key, { scope, content })
        headers.set('Content-Type', body.type)
        headers.set('Idempotency-Key', key)
        if (target) {
          headers.set('X-Supplements', target.documentId)
          headers.set('X-Document-Version', String(target.version))
        }
      } else {
        headers.set('Content-Type', 'application/json')
        body = JSON.stringify({ birthDate })
      }
      const response = await fetch('/api/patient-channel/' + (file ? 'documents' : 'verify'), {
        headers, method: 'POST', body, cache: 'no-store', signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (response.status === 403 || response.status === 409 || (file && response.status === 401)) {
        changeTarget()
        setNotice('入口或资料状态已变化，请重新核对。')
        return await refresh()
      }
      if (!response.ok) return setNotice(response.status === 429 ? '已达到上传限制，请稍后再试或联系医院。'
        : response.status === 413 ? '已超过文件或累计大小限制。' : response.status === 415 ? '文件无法识别，请换用图片或有效 PDF。'
        : file ? '未能确认上传，请重试。' : '核对未通过，请检查出生日期或联系医院。')
      if (file) {
        documentReceiptSchema.parse(await response.json())
        if (key) draft.pending?.delete(key)
        if (controller.signal.aborted) return
        changeTarget()
        setNotice('已上传，等待医生核对。')
      } else patientSessionSchema.parse(await response.json())
      if (!controller.signal.aborted) await refresh()
    } catch { setNotice('无法处理，请检查网络和文件格式后重试。') }
    finally { setBusy(false) }
  }

  const activeFileLabel = photo ? `已拍摄 · ${photo.name}` : pickedName ? `已选择 · ${pickedName}` : ''
  const maxSizeLabel = data.fileBytes >= 1024 * 1024
    ? `${(data.fileBytes / (1024 * 1024)).toFixed(0)} MB`
    : `${Math.round(data.fileBytes / 1024)} KB`

  return <div className="upload-shell">
    {data.materialTitle && !target && <section className="banner upload-quick-card" aria-label="角色卡随身外院报告">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base"><FileText className="size-4 shrink-0 text-primary" aria-hidden="true" /><span>角色卡随身外院报告</span></h2>
        <Badge variant="secondary">快捷交付</Badge>
      </div>
      <small className="upload-hint">一键交给接诊医生核验原件，不会自动写入病历。</small>
      <button disabled={busy} type="button" onClick={() => void submitMaterial()}>
        提交随身报告 · {data.materialTitle}
      </button>
    </section>}
    <form className="upload-form" onSubmit={event => { event.preventDefault(); void submit(photo ?? picker.current?.files?.[0]) }}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base">
          {target ? <RefreshCw className="size-4 shrink-0 text-primary" aria-hidden="true" /> : <UploadCloud className="size-4 shrink-0 text-primary" aria-hidden="true" />}
          <span>{target ? '补交完整报告' : camera ? '拍照或选择报告' : '上传检查报告或照片'}</span>
        </h2>
        <Badge variant="outline">{target ? '原件替换' : '图片 / PDF'}</Badge>
      </div>
      {target && <p className="upload-target">{targetIndex < 0 ? '目标资料已变化，请取消后重新选择。' : targetLabel(target, targetIndex)}</p>}
      <div className="upload-picker-grid">
        <label className={`upload-tile${pickedName ? ' selected' : ''}`}>
          <input
            ref={picker}
            className="sr-only"
            required={!photo}
            disabled={busy}
            type="file"
            accept="image/*,application/pdf,.pdf"
            onChange={event => {
              setPhoto(undefined)
              setPickedName(event.currentTarget.files?.[0]?.name ?? '')
              setNotice('')
            }}
          />
          <UploadCloud className="size-5 shrink-0" aria-hidden="true" />
          <span className="upload-tile-title">选择图片或 PDF</span>
          <span className="upload-tile-sub">相册 / 文件（上限 {maxSizeLabel}）</span>
        </label>
        <label className={`upload-tile take-photo${photo ? ' selected' : ''}`}>
          <input
            className="sr-only"
            type="file"
            disabled={busy}
            accept="image/*"
            capture="environment"
            onChange={event => {
              const captured = event.currentTarget.files?.[0]
              if (!captured) return
              event.currentTarget.value = ''
              if (picker.current) picker.current.value = ''
              setPickedName('')
              setPhoto(captured)
              setNotice('')
            }}
          />
          <Camera className="size-5 shrink-0" aria-hidden="true" />
          <span className="upload-tile-title">拍照</span>
          <span className="upload-tile-sub">直接拍摄纸质报告</span>
        </label>
      </div>
      {activeFileLabel && <div className="upload-selected-file">{activeFileLabel}</div>}
      <details className="upload-optional">
        <summary>补充报告机构与日期（选填）</summary>
        <div className="upload-optional-fields">
          <label>报告机构（选填）<input disabled={busy} placeholder="如：市第一人民医院" value={institution} maxLength={120} autoComplete="off"
            onChange={event => setInstitution(event.currentTarget.value)} /></label>
          <label>报告日期（选填）<input disabled={busy} type="date" value={date}
            onChange={event => setDate(event.currentTarget.value)} /></label>
          <small className="upload-hint">图片将在本机压缩并自动移除拍摄位置信息。</small>
        </div>
      </details>
      <div className="upload-actions">
        <button disabled={busy || (!!target && targetIndex < 0)}>{busy ? '处理中…' : target ? '提交补件' : '上传资料'}</button>
        {target && <button type="button" className="secondary" disabled={busy} onClick={() => changeTarget()}>取消补件</button>}
      </div>
      <p className="upload-status" role="status">{notice}</p>
    </form>
    {!data.verified ? <details className="upload-verify"><summary className="flex items-center gap-1.5"><ShieldCheck className="size-4 shrink-0" aria-hidden="true" /><span>复诊核对与补件（可选）</span></summary>
      <small className="upload-hint">核对出生日期后可查看已提交资料并补传替换原件（替换后旧采信依据立即失效）。</small>
      <form autoComplete="off" onSubmit={event => {
        event.preventDefault()
        const input = event.currentTarget.querySelector('input')!
        void submit(undefined, input.value)
        input.value = ''
      }}><label>出生日期<input type="date" required /></label><button disabled={busy}>核对本人信息</button></form>
    </details> : <section className="upload-list">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base">资料核对状态</h2>
        <Badge variant="secondary">已核对本人</Badge>
      </div>
      <small className="upload-hint">可在有效诊前会话内补传替换原件；原件替换后旧采信依据立即失效，历史版本保留供医生对照。</small>
      {data.documents.map((item, index) => <article key={item.documentId}>
        <div className="row items-center">
          <strong>{targetLabel(item, index)}</strong>
          <Badge variant={statusBadgeVariant[item.status]}>{statusLabel[item.status]}</Badge>
        </div>
        <small>{new Date(item.uploadedAt).toLocaleString()} · {statusLabel[item.status]}</small>
        {item.status === 'pending' && <button disabled={busy} onClick={() => {
          changeTarget(item)
          picker.current?.focus()
        }}>补交完整报告</button>}
      </article>)}
    </section>}
  </div>
}
