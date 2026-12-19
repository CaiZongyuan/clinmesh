import { FileText, RefreshCw } from 'lucide-react'
import { time } from './task.ts'
import { useEffect, useRef, useState } from 'react'
import { documentReceiptSchema, patientSessionSchema, type PatientDocuments } from '@clinmesh/contracts/patient-channel'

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

export function Upload({ clueId, page, data, draft, refresh, onMaterial, onSupplement }: { clueId?: string | undefined; onMaterial?: (material: { title: string; id: string }) => void; onSupplement?: (id: string) => void; page: string; data: PatientDocuments; draft: UploadDraft; refresh: () => Promise<void> }) {
  const [notice, setNotice] = useState('')
  const [institution, setInstitution] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState(draft.target)
  const [photo, setPhoto] = useState<File>()
  const [pickedName, setPickedName] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  const picker = useRef<HTMLInputElement>(null)
  const replaced = new Set(data.documents.map(item => item.supplements))
  const available = (item: Target) => item.status === 'pending' && !replaced.has(item.documentId)
  const targetIndex = data.documents.findIndex(item => item.documentId === target?.documentId && item.version === target.version && available(item))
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
        headers: { 'X-Patient-Page': page, ...(clueId && { 'X-Previsit-Clue': clueId }) }, method: 'POST', cache: 'no-store', signal: controller.signal,
      })
      if (!response.ok) throw new Error()
      const receipt = documentReceiptSchema.parse(await response.json())
      if (!controller.signal.aborted) {
        if (data.materialTitle) onMaterial?.({ title: data.materialTitle, id: receipt.documentId })
        setNotice('随身报告已提交，等待医生核对。')
        await refresh()
      }
    } catch {
      if (!controller.signal.aborted) setNotice('未确认提交，请核对入口后重试。')
    } finally { setBusy(false) }
  }

  async function submit(file?: File, birthDate?: string, own?: Pick<Target, 'documentId' | 'version'>) {
    if (busy || (!file && !birthDate)) return
    const source = own ?? target
    if (file && !own && (!target || targetIndex < 0 || !data.verified)) return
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
        const issuer = own ? '' : institution.trim()
        const reportDate = own ? '' : date
        const scope = JSON.stringify([page, source?.documentId, source?.version, body.type, issuer, reportDate])
        if (issuer) headers.set('X-Document-Institution', encodeURIComponent(issuer))
        if (reportDate) headers.set('X-Document-Date', reportDate)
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
        if (source) {
          headers.set('X-Supplements', source.documentId)
          headers.set('X-Document-Version', String(source.version))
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
        if (source) onSupplement?.(source.documentId)
        changeTarget()
        setNotice('已上传，等待医生核对。')
      } else patientSessionSchema.parse(await response.json())
      if (!controller.signal.aborted) await refresh()
    } catch { setNotice('无法处理，请检查网络和文件格式后重试。') }
    finally { setBusy(false) }
  }

  const activeFileLabel = photo ? `已拍摄 · ${photo.name}` : pickedName ? `已选择 · ${pickedName}` : ''
  return <div className="supplements">
    {!!data.replaceable?.length && <div className="sec">
      <h3>已上传</h3>
      {data.replaceable.map((item, index) => {
        const title = item.title ?? '资料 ' + (index + 1)
        return <label className="doc replace" key={item.documentId}>
          <span className="thumb"><FileText /></span>
          <span><span className="t">{title}</span><span className="s">{time(item.uploadedAt)}</span></span>
          <span className="badge pending"><RefreshCw size={14} /> 换版</span>
          <input type="file" className="sr-only" accept="image/*,application/pdf,.pdf" aria-label={'换版 ' + title}
            disabled={busy} onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void submit(file, undefined, item)
            }} />
        </label>
      })}
    </div>}
    {data.materialTitle && !target && (
      <button className="doc" disabled={busy} type="button" onClick={() => void submitMaterial()}>
        <span className="sr-only">角色卡随身外院报告</span>
        提交随身报告 · {data.materialTitle}
      </button>
    )}
    {data.canVerify && !data.verified && (
      <details className="sec">
        <summary>复诊核对与补件（可选）</summary>
        <form autoComplete="off" onSubmit={event => {
          event.preventDefault()
          const input = event.currentTarget.querySelector('input')!
          void submit(undefined, input.value)
          input.value = ''
        }}>
          <label>出生日期<input data-agent-secret="" type="date" required disabled={busy} /></label>
          <button className="btn primary block" disabled={busy}>核对本人信息</button>
        </form>
      </details>
    )}
    {data.verified && <>
      <div className="sec">
        <h3>已核对本人 · 资料核对状态</h3>
        <small>原件替换后旧采信依据立即失效，需医生重新核对。</small>
        {data.documents.filter(item => !data.replaceable?.some(own => own.documentId === item.documentId)).map((item, index) => <article className="doc" key={item.documentId}>
          <div>
            <div className="t">{targetLabel(item, index)}</div>
            <div className="s">{new Date(item.uploadedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' })} · {replaced.has(item.documentId) ? '已有补件' : statusLabel[item.status]}</div>
          </div>
          {available(item) && <button className="btn ghost" disabled={busy} onClick={() => changeTarget(item)}>补交完整报告</button>}
        </article>)}
      </div>
      {target && <form className="sec" onSubmit={event => { event.preventDefault(); void submit(photo ?? picker.current?.files?.[0]) }}>
        <p>{targetIndex < 0 ? '目标资料已变化，请取消后重新选择。' : targetLabel(target, targetIndex)}</p>
        <div className="pick">
          <label>选择图片或 PDF
            <input ref={picker} className="sr-only" required={!photo} disabled={busy} type="file" accept="image/*,application/pdf,.pdf"
              onChange={event => {
                setPhoto(undefined)
                setPickedName(event.currentTarget.files?.[0]?.name ?? '')
                setNotice('')
              }} />
          </label>
          <label>拍照补件
            <input className="sr-only" type="file" disabled={busy} accept="image/*" capture="environment"
              onChange={event => {
                const captured = event.currentTarget.files?.[0]
                if (!captured) return
                event.currentTarget.value = ''
                if (picker.current) picker.current.value = ''
                setPickedName('')
                setPhoto(captured)
                setNotice('')
              }} />
          </label>
        </div>
        {activeFileLabel && <div>{activeFileLabel}</div>}
        <details>
          <summary>补充报告机构与日期（选填）</summary>
          <label>报告机构（选填）<input disabled={busy} maxLength={120} autoComplete="off" value={institution}
            onChange={event => setInstitution(event.currentTarget.value)} /></label>
          <label>报告日期（选填）<input disabled={busy} type="date" value={date}
            onChange={event => setDate(event.currentTarget.value)} /></label>
        </details>
        <button className="btn primary block" data-agent-confirm="" disabled={busy || targetIndex < 0}>{busy ? '处理中…' : '提交补件'}</button>
        <button type="button" className="btn ghost block" disabled={busy} onClick={() => changeTarget()}>取消补件</button>
      </form>}
    </>}
    <p role="status">{notice}</p>
  </div>
}
