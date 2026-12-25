import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Camera, ChevronLeft, FileText, ImageIcon, RefreshCw, X } from 'lucide-react'
import {
  documentReceiptSchema,
  documentRecognitionResponseSchema,
  patientDocumentsSchema,
  type DocumentRecognition,
  type PatientDocuments,
} from '@clinmesh/contracts/patient-channel'
import {
  MaterialCard,
  type MaterialCardState,
  type MaterialCorrection,
  type MedicationBoxVerification,
} from './material-cards.tsx'
import { prepare, sameContent, Upload, type UploadDraft } from './upload.tsx'
import { Sheet } from './review.tsx'

type Position = { after: number; order: number }

type Photo = Position & {
  id: string
  pageIndex: number
  clueId?: string | undefined
  batch: string
  file: File
  url: string
  progress: number
  failed?: boolean
  documentId?: string
  recognition?: DocumentRecognition | undefined
  duplicateOf?: string | undefined
  recognizing?: boolean | undefined
  recognitionError?: boolean | undefined
  cardState?: MaterialCardState | undefined
  blob?: Blob
}

export type AttachmentOptions = {
  autoRecognize?: boolean | undefined
  renderReadAloud?: ((messageId: string, reply: string) => ReactNode) | undefined
  onMaterialAction?: ((
    documentId: string,
    action: {
      type: 'confirm' | 'correct' | 'verify-medication'
      title?: string | undefined
      medNames?: readonly string[] | undefined
      correction?: MaterialCorrection | undefined
      medicationVerification?: MedicationBoxVerification | undefined
    },
  ) => void) | undefined
}

function buildMaterialReplyText(input: {
  readonly recognition?: DocumentRecognition | undefined
  readonly recognizing?: boolean | undefined
  readonly isPdf: boolean
  readonly pages: string
}): string {
  const { recognition, recognizing, isPdf, pages } = input
  const originalLabel = isPdf ? '原件' : '原图'
  if (recognizing) {
    return '已收到您上传的资料，正在帮您识别主要内容，您可以继续对话，识别完成后会展示在这里并一并交给医生核对。'
  }
  if (!recognition || recognition.category === 'unrecognized') {
    return `资料已收到（共 ${pages}），未能自动识别出结构化内容，${originalLabel}已完整保留，会直接交给接诊医生查看。`
  }
  const category = recognition.category
    ?? (recognition.reportItems?.length ? 'report' : recognition.medications?.length ? 'medication-box' : 'other')
  if (category === 'irrelevant') {
    return '这张照片看起来可能与本次就诊无关，不会自动带入诊前整理；如果是误传，可以直接点下方「删除」。'
  }
  if (category === 'prescription') {
    return `收到了外院处方（共 ${pages}），${originalLabel}已为您保存好，会交给接诊医生核对实际用药情况。`
  }
  if (category === 'medication-box') {
    return `收到了您上传的药盒照片（${recognition.name}，共 ${pages}），我已先整理出包装信息，会交给接诊医生参考。药盒规格不代表实际服药情况，请在下方核实目前是否在用、频率和剂量。`
  }
  if (category === 'report') {
    const items = recognition.reportItems ?? []
    const highlighted = items.filter(item => (
      item.status ? !['within', 'unknown'].includes(item.status) : Boolean(item.flag && item.flag !== '正常')
    ))
    const rawName = recognition.name.trim()
    const namedDoc = rawName.startsWith('外院') ? rawName : `外院${rawName}`
    const prefix = recognition.source && recognition.source !== '外院报告' && !rawName.includes(recognition.source)
      ? `${recognition.source}${recognition.date ? ` ${recognition.date} 的` : '的'}${rawName}`
      : `${namedDoc}${recognition.date ? `（${recognition.date}）` : ''}`
    if (highlighted.length > 0) {
      return `收到了，这是${prefix}，共 ${pages}，识别到 ${items.length} 项，其中 ${highlighted.length} 项原单标注偏高/偏低或异常。我已先整理在下方，稍后会连同${originalLabel}一起交给接诊医生核对；您可以核对一下，无误可点「确认摘录」，有出入可点「纠错」。`
    }
    if (items.length > 0) {
      return `收到了，这是${prefix}，共 ${pages}，识别到的 ${items.length} 项均在参考范围内。我已先整理在下方，稍后会连同${originalLabel}一起交给接诊医生核对；如有出入可点「纠错」。`
    }
    return `收到了，这是${prefix}，共 ${pages}，会连同${originalLabel}一起交给接诊医生核对。`
  }
  return `收到了您上传的资料（${recognition.name}，共 ${pages}），会连同${originalLabel}一起交给接诊医生核对。`
}

type HydratedDoc = {
  documentId: string
  version: number
  uploadedAt: string
  recognition?: DocumentRecognition | undefined
  duplicateOf?: string | undefined
  recognizing?: boolean | undefined
  recognitionError?: boolean | undefined
  cardState?: MaterialCardState | undefined
}

const endpoint = '/api/patient-channel/documents'
const hydratedDocFlagKey = (page: string) => `patient-previsit-docs:${page}`
function markHasUploadedDocs(page: string, hasDocs: boolean) {
  if (!page) return
  try {
    if (hasDocs) sessionStorage.setItem(hydratedDocFlagKey(page), '1')
    else sessionStorage.removeItem(hydratedDocFlagKey(page))
  } catch {
    // 隐私模式或测试环境禁用 sessionStorage 时忽略。
  }
}
function hadUploadedDocs(page: string): boolean {
  if (!page) return false
  try {
    return sessionStorage.getItem(hydratedDocFlagKey(page)) === '1'
  } catch {
    return false
  }
}
const choices = [
  ['拍照', Camera],
  ['相册', ImageIcon],
  ['文件', FileText],
] as const

function hasRichMaterialCard(photo: Photo): boolean {
  if (photo.recognizing || photo.recognitionError || photo.duplicateOf || photo.cardState) return true
  const rec = photo.recognition
  if (!rec) return false
  return Boolean(
    rec.category !== undefined
    || rec.summary !== undefined
    || rec.reportKind !== undefined
    || rec.reportItems !== undefined
    || rec.medications !== undefined
    || rec.duplicateOf !== undefined
    || rec.relevant !== undefined
    || rec.recognizedAt !== undefined,
  )
}

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || (!file.type && /\.pdf$/i.test(file.name))
}

export function useAttachments(
  page: string,
  dismiss: () => void,
  after: number,
  phase?: string,
  clues: { title: string; clueId?: string | undefined }[] = [],
  options?: AttachmentOptions,
) {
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
  const [hydratedDocs, setHydratedDocs] = useState<HydratedDoc[]>([])
  const [index, show] = useState<number>()
  const [error, setError] = useState(false)
  const urls = useRef(new Set<string>())
  const pending = useRef(new Set<XMLHttpRequest>())
  const xhrs = useRef(new Map<string, XMLHttpRequest>())
  const recControllers = useRef(new Map<string, AbortController>())
  const recTokens = useRef(new Map<string, number>())
  const withdrawnIds = useRef(new Set<string>())
  const tokenSeq = useRef(0)
  const camera = useRef<HTMLInputElement>(null)
  const current = index === undefined ? undefined : photos[index]
  const headers = { 'X-Patient-Page': page }
  const autoRecognize = options?.autoRecognize !== false

  useEffect(() => {
    const handles = urls.current
    const requests = pending.current
    const activeRecognitions = recControllers.current
    return () => {
      listing.current?.abort()
      for (const request of requests) request.abort()
      for (const controller of activeRecognitions.values()) controller.abort()
      activeRecognitions.clear()
      for (const url of handles) URL.revokeObjectURL(url)
      handles.clear()
    }
  }, [])

  function syncHydratedFromList(next: PatientDocuments) {
    const combined = [...next.documents, ...(next.ownDocuments ?? [])]
    const superseded = new Set(combined.map(item => item.supplements).filter(Boolean))
    const activeById = new Map<string, {
      readonly documentId: string
      readonly version: number
      readonly uploadedAt: string
      readonly recognition?: DocumentRecognition | undefined
      readonly duplicateOf?: string | undefined
    }>()
    for (const item of combined) {
      if (
        item.status === 'pending'
        && item.version === 1
        && !superseded.has(item.documentId)
        && !withdrawnIds.current.has(item.documentId)
        && !activeById.has(item.documentId)
      ) {
        activeById.set(item.documentId, {
          documentId: item.documentId,
          version: item.version,
          uploadedAt: item.uploadedAt,
          recognition: item.recognition,
          duplicateOf: item.duplicateOf,
        })
      }
    }
    const activeRows = [...activeById.values()]
    markHasUploadedDocs(page, activeRows.length > 0)
    setHydratedDocs(prev => {
      const prevById = new Map(prev.map(item => [item.documentId, item]))
      return activeRows.map(item => {
        const existing = prevById.get(item.documentId)
        return {
          documentId: item.documentId,
          version: item.version,
          uploadedAt: item.uploadedAt,
          recognition: item.recognition ?? existing?.recognition,
          duplicateOf: item.duplicateOf ?? existing?.duplicateOf,
          recognizing: existing?.recognizing,
          recognitionError: existing?.recognitionError,
          cardState: existing?.cardState,
        }
      })
    })
  }

  useEffect(() => {
    if (!page || !hadUploadedDocs(page)) return
    const controller = new AbortController()
    void Promise.resolve(
      fetch(endpoint, { headers: { 'X-Patient-Page': page }, cache: 'no-store', signal: controller.signal }),
    )
      .then(async response => {
        if (!response || !response.ok || controller.signal.aborted) return
        const parsed = patientDocumentsSchema.safeParse(await response.json().catch(() => null))
        if (parsed.success && !controller.signal.aborted) {
          syncHydratedFromList(parsed.data)
        }
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [page])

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
      if (!controller.signal.aborted) {
        setData(next)
        syncHydratedFromList(next)
      }
    } catch {
      if (!controller.signal.aborted) {
        setData(undefined)
        setError(true)
      }
    }
  }

  function patch(id: string, change: Partial<Photo>) {
    if (withdrawnIds.current.has(id)) return
    setPhotos((rows) => rows.map((row) => (row.id === id ? { ...row, ...change } : row)))
  }

  async function recognizePhoto(rowId: string, documentId: string, force = false) {
    if (withdrawnIds.current.has(rowId) || withdrawnIds.current.has(documentId)) return
    recControllers.current.get(rowId)?.abort()
    const controller = new AbortController()
    recControllers.current.set(rowId, controller)
    const token = ++tokenSeq.current
    recTokens.current.set(rowId, token)
    const isStale = () => (
      controller.signal.aborted
      || recTokens.current.get(rowId) !== token
      || withdrawnIds.current.has(rowId)
      || withdrawnIds.current.has(documentId)
    )
    patch(rowId, { recognizing: true, recognitionError: false })
    try {
      const response = await fetch(`${endpoint}/${documentId}/recognize`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
        cache: 'no-store',
        signal: controller.signal,
      })
      if (isStale()) return
      const payload = await response.json().catch(() => null)
      if (isStale()) return
      const parsed = documentRecognitionResponseSchema.safeParse(payload)
      if (response.status === 409) {
        if (parsed.success && parsed.data.status === 'withdrawn') {
          withdrawnIds.current.add(rowId)
          withdrawnIds.current.add(documentId)
          setPhotos((rows) => rows.filter((item) => item.id !== rowId))
          return
        }
        patch(rowId, { recognizing: false, recognitionError: true })
        return
      }
      if (!response.ok || !parsed.success) {
        patch(rowId, { recognizing: false, recognitionError: true })
        return
      }
      if (parsed.data.status === 'withdrawn') {
        withdrawnIds.current.add(rowId)
        withdrawnIds.current.add(documentId)
        setPhotos((rows) => rows.filter((item) => item.id !== rowId))
        return
      }
      patch(rowId, {
        recognizing: false,
        recognitionError: false,
        ...(parsed.data.recognition ? { recognition: parsed.data.recognition } : {}),
        ...(parsed.data.duplicateOf ? { duplicateOf: parsed.data.duplicateOf } : {}),
      })
    } catch {
      if (!isStale()) patch(rowId, { recognizing: false, recognitionError: true })
    } finally {
      if (recControllers.current.get(rowId) === controller) recControllers.current.delete(rowId)
    }
  }

  async function send(row: Photo) {
    if (withdrawnIds.current.has(row.id)) return
    patch(row.id, { failed: false, progress: 0 })
    const fail = () => {
      if (!withdrawnIds.current.has(row.id)) patch(row.id, { failed: true })
    }
    try {
      const blob = row.blob ?? (await prepare(row.file))
      if (!urls.current.has(row.url) || withdrawnIds.current.has(row.id)) return
      patch(row.id, { blob })
      const xhr = new XMLHttpRequest()
      pending.current.add(xhr)
      xhrs.current.set(row.id, xhr)
      xhr.open('POST', endpoint)
      xhr.timeout = 60000
      xhr.setRequestHeader('X-Patient-Page', page)
      if (row.clueId) xhr.setRequestHeader('X-Previsit-Clue', row.clueId)
      xhr.setRequestHeader('Idempotency-Key', row.id)
      xhr.upload.onprogress = (e) => {
        if (withdrawnIds.current.has(row.id)) return
        if (e.lengthComputable) patch(row.id, { progress: Math.min(99, Math.floor((100 * e.loaded) / e.total)) })
      }
      xhr.onerror = xhr.ontimeout = fail
      xhr.onloadend = () => {
        pending.current.delete(xhr)
        if (xhrs.current.get(row.id) === xhr) xhrs.current.delete(row.id)
      }
      xhr.responseType = 'json'
      xhr.onload = () => {
        const result = documentReceiptSchema.safeParse(xhr.response)
        if (withdrawnIds.current.has(row.id) || !urls.current.has(row.url)) {
          if (withdrawnIds.current.has(row.id) && xhr.status === 200 && result.success) {
            withdrawnIds.current.add(result.data.documentId)
            void fetch(`${endpoint}/${result.data.documentId}/withdraw`, { method: 'POST', headers }).catch(() => undefined)
          }
          return
        }
        if (xhr.status !== 200 || !result.success) return fail()
        markHasUploadedDocs(page, true)
        patch(row.id, {
          progress: 100,
          documentId: result.data.documentId,
          recognition: result.data.recognition,
          ...(result.data.duplicateOf ? { duplicateOf: result.data.duplicateOf } : {}),
        })
        if (!result.data.recognition && autoRecognize) {
          void recognizePhoto(row.id, result.data.documentId, false)
        }
      }
      xhr.send(blob)
    } catch {
      fail()
    }
  }

  function forget(row: Photo) {
    withdrawnIds.current.add(row.id)
    if (row.documentId) withdrawnIds.current.add(row.documentId)
    recTokens.current.set(row.id, ++tokenSeq.current)
    recControllers.current.get(row.id)?.abort()
    recControllers.current.delete(row.id)
    xhrs.current.get(row.id)?.abort()
    xhrs.current.delete(row.id)
    urls.current.delete(row.url)
    URL.revokeObjectURL(row.url)
    setPhotos((rows) => rows.filter((item) => item.id !== row.id))
  }

  function patchHydrated(documentId: string, change: Partial<HydratedDoc>) {
    if (withdrawnIds.current.has(documentId)) return
    setHydratedDocs(rows => rows.map(row => (row.documentId === documentId ? { ...row, ...change } : row)))
  }

  async function recognizeHydrated(documentId: string, force = false) {
    if (withdrawnIds.current.has(documentId)) return
    recControllers.current.get(documentId)?.abort()
    const controller = new AbortController()
    recControllers.current.set(documentId, controller)
    const token = ++tokenSeq.current
    recTokens.current.set(documentId, token)
    const isStale = () => (
      controller.signal.aborted
      || recTokens.current.get(documentId) !== token
      || withdrawnIds.current.has(documentId)
    )
    patchHydrated(documentId, { recognizing: true, recognitionError: false })
    try {
      const response = await fetch(`${endpoint}/${documentId}/recognize`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
        cache: 'no-store',
        signal: controller.signal,
      })
      if (isStale()) return
      const payload = await response.json().catch(() => null)
      if (isStale()) return
      const parsed = documentRecognitionResponseSchema.safeParse(payload)
      if (response.status === 409) {
        if (parsed.success && parsed.data.status === 'withdrawn') {
          withdrawnIds.current.add(documentId)
          setHydratedDocs(rows => rows.filter(item => item.documentId !== documentId))
          return
        }
        patchHydrated(documentId, { recognizing: false, recognitionError: true })
        return
      }
      if (!response.ok || !parsed.success) {
        patchHydrated(documentId, { recognizing: false, recognitionError: true })
        return
      }
      if (parsed.data.status === 'withdrawn') {
        withdrawnIds.current.add(documentId)
        setHydratedDocs(rows => rows.filter(item => item.documentId !== documentId))
        return
      }
      patchHydrated(documentId, {
        recognizing: false,
        recognitionError: false,
        ...(parsed.data.recognition ? { recognition: parsed.data.recognition } : {}),
        ...(parsed.data.duplicateOf ? { duplicateOf: parsed.data.duplicateOf } : {}),
      })
    } catch {
      if (!isStale()) patchHydrated(documentId, { recognizing: false, recognitionError: true })
    } finally {
      if (recControllers.current.get(documentId) === controller) recControllers.current.delete(documentId)
    }
  }

  async function removeHydrated(documentId: string) {
    withdrawnIds.current.add(documentId)
    recTokens.current.set(documentId, ++tokenSeq.current)
    recControllers.current.get(documentId)?.abort()
    recControllers.current.delete(documentId)
    try {
      const response = await fetch(`${endpoint}/${documentId}/withdraw`, { method: 'POST', headers })
      if (!response.ok) throw new Error()
      documentReceiptSchema.parse(await response.json())
      setHydratedDocs(rows => rows.filter(item => item.documentId !== documentId))
      return true
    } catch {
      withdrawnIds.current.delete(documentId)
      setError(true)
      return false
    }
  }

  function replaced(id: string) {
    const original = photos.find(photo => photo.documentId === id)
    if (original) forget(original)
    setHydratedDocs(rows => rows.filter(item => item.documentId !== id))
    if (submitted?.id === id) setSubmitted(undefined)
  }

  async function remove(row: Photo) {
    const wasWithdrawn = withdrawnIds.current.has(row.id)
    withdrawnIds.current.add(row.id)
    if (row.documentId) withdrawnIds.current.add(row.documentId)
    recTokens.current.set(row.id, ++tokenSeq.current)
    recControllers.current.get(row.id)?.abort()
    recControllers.current.delete(row.id)
    xhrs.current.get(row.id)?.abort()
    xhrs.current.delete(row.id)
    if (row.documentId) {
      try {
        const response = await fetch(endpoint + '/' + row.documentId + '/withdraw', { method: 'POST', headers })
        if (!response.ok) throw new Error()
        documentReceiptSchema.parse(await response.json())
      } catch {
        if (!wasWithdrawn) {
          withdrawnIds.current.delete(row.id)
          withdrawnIds.current.delete(row.documentId)
        }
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
    const rows: Photo[] = files.map((file, idx) => {
      const url = URL.createObjectURL(file)
      urls.current.add(url)
      return {
        file,
        url,
        clueId: current?.clueId ?? clueId,
        batch,
        order,
        pageIndex: (position ?? photos.length) + idx,
        after: current?.after ?? after,
        id: crypto.randomUUID(),
        progress: 0,
      }
    })
    setPhotos((old) => {
      const next = [...old]
      next.splice(position ?? old.length, 0, ...rows)
      return next.map((item, idx) => (item.batch === batch ? { ...item, pageIndex: idx } : item))
    })
    rows.forEach((row) => void send(row))
    close()
  }

  // 同批尚未传完时保留选择顺序和重试页码；部分失败时已完成页仍可独立核对，收齐后按识别结果合并多页资料。
  const unfinished = new Set(photos.filter(row => !row.documentId).map(row => row.batch))
  function groupPages(rows: Photo[], preserveBatch: boolean) {
    const groups = new Map<string, Photo[]>()
    for (const photo of rows) {
      const key = preserveBatch && unfinished.has(photo.batch)
        ? photo.batch
        : JSON.stringify([photo.batch, photo.blob?.type, photo.recognition, photo.duplicateOf, photo.cardState, photo.recognizing])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(photo)
    }
    return Array.from(groups.values()).map(group => [...group].sort((a, b) => a.pageIndex - b.pageIndex))
  }

  const groups = groupPages(photos, true)
  const ready = unfinished.size ? groupPages(photos.filter(photo => photo.documentId), false) : groups
  const localDocumentIds = new Set(photos.map(item => item.documentId).filter((id): id is string => Boolean(id)))
  const remainingHydrated = hydratedDocs.filter(doc => (
    !localDocumentIds.has(doc.documentId)
    && doc.documentId !== submitted?.id
    && !withdrawnIds.current.has(doc.documentId)
  ))
  const count = ready.length + remainingHydrated.length + Number(!!submitted)

  const preview = (photo: Photo) =>
    photo.file.type.startsWith('image/') ? (
      <img alt={photo.file.name} src={photo.url} />
    ) : (
      <a download={photo.file.name} href={photo.url}>
        {photo.file.name}
      </a>
    )

  const badge = <span className="badge pending">待医生核对</span>

  function updateCardState(rows: Photo[], updater: (prev: MaterialCardState | undefined) => MaterialCardState) {
    const ids = new Set(rows.map(item => item.id))
    setPhotos((prev) => prev.map((item) => (ids.has(item.id) ? { ...item, cardState: updater(item.cardState) } : item)))
  }

  function report(rows: Photo[], reply: boolean) {
    const first = rows[0]!
    const info = first.recognition
    const pages = rows.length + ' 页'
    if (hasRichMaterialCard(first)) {
      const docId = first.documentId
      const isPdf = isPdfFile(first.file)
      const replyText = reply
        ? buildMaterialReplyText({ recognition: info, recognizing: first.recognizing, isPdf, pages })
        : undefined
      return (
        <div key={first.id} className={reply ? 'msg a cm-mat-wrap' : 'cm-mat-wrap'}>
          {replyText && <p className="cm-mat-reply">{replyText}</p>}
          {replyText && !first.recognizing && options?.renderReadAloud?.(`mat:${docId ?? first.id}`, replyText)}
          <MaterialCard
            recognition={info}
            fileName={first.file.name}
            pages={rows.length}
            isPdf={isPdf}
            pdfUrl={isPdf ? first.url : undefined}
            duplicateOf={first.duplicateOf}
            recognizing={first.recognizing}
            recognitionError={first.recognitionError}
            cardState={first.cardState}
            onPreview={() => show(photos.indexOf(first))}
            onReRecognize={() => {
              if (docId) void recognizePhoto(first.id, docId, true)
            }}
            onConfirm={docId ? () => {
              const nextConfirmed = !first.cardState?.confirmed
              updateCardState(rows, prev => ({ ...prev, confirmed: nextConfirmed }))
              if (nextConfirmed) {
                options?.onMaterialAction?.(docId, {
                  type: 'confirm',
                  title: info?.name ?? first.file.name,
                })
              }
            } : undefined}
            onCorrect={docId ? (correction) => {
              updateCardState(rows, prev => ({ ...prev, correction }))
              options?.onMaterialAction?.(docId, {
                type: 'correct',
                title: info?.name ?? first.file.name,
                correction,
              })
            } : undefined}
            onVerifyMedication={docId ? (medicationVerification) => {
              updateCardState(rows, prev => ({ ...prev, medicationVerification }))
              options?.onMaterialAction?.(docId, {
                type: 'verify-medication',
                title: info?.name ?? first.file.name,
                medNames: info?.medications?.map(item => item.name),
                medicationVerification,
              })
            } : undefined}
            onDelete={async () => {
              if (await remove(first)) show(undefined)
            }}
          />
        </div>
      )
    }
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

  function renderHydratedDoc(doc: HydratedDoc, reply: boolean) {
    const label = doc.recognition?.name ?? `已上传资料 ${doc.documentId.slice(0, 8)}`
    const replyText = reply
      ? buildMaterialReplyText({ recognition: doc.recognition, recognizing: doc.recognizing, isPdf: false, pages: '1 页' })
      : undefined
    return (
      <div key={doc.documentId} className={reply ? 'msg a cm-mat-wrap' : 'cm-mat-wrap'}>
        {replyText && <p className="cm-mat-reply">{replyText}</p>}
        {replyText && !doc.recognizing && options?.renderReadAloud?.(`mat:${doc.documentId}`, replyText)}
        <MaterialCard
          recognition={doc.recognition}
          fileName={label}
          pages={1}
          isPdf={false}
          duplicateOf={doc.duplicateOf}
          recognizing={doc.recognizing}
          recognitionError={doc.recognitionError}
          cardState={doc.cardState}
          onPreview={upload}
          onReRecognize={() => {
            void recognizeHydrated(doc.documentId, true)
          }}
          onConfirm={() => {
            const nextConfirmed = !doc.cardState?.confirmed
            patchHydrated(doc.documentId, { cardState: { ...doc.cardState, confirmed: nextConfirmed } })
            if (nextConfirmed) {
              options?.onMaterialAction?.(doc.documentId, {
                type: 'confirm',
                title: doc.recognition?.name ?? label,
              })
            }
          }}
          onCorrect={(correction) => {
            patchHydrated(doc.documentId, { cardState: { ...doc.cardState, correction } })
            options?.onMaterialAction?.(doc.documentId, {
              type: 'correct',
              title: doc.recognition?.name ?? label,
              correction,
            })
          }}
          onVerifyMedication={(medicationVerification) => {
            patchHydrated(doc.documentId, { cardState: { ...doc.cardState, medicationVerification } })
            options?.onMaterialAction?.(doc.documentId, {
              type: 'verify-medication',
              title: doc.recognition?.name ?? label,
              medNames: doc.recognition?.medications?.map(item => item.name),
              medicationVerification,
            })
          }}
          onDelete={async () => {
            await removeHydrated(doc.documentId)
          }}
        />
      </div>
    )
  }

  const documents = count ? (
    <>
      {remainingHydrated.map(doc => renderHydratedDoc(doc, false))}
      {ready.map(rows => report(rows, false))}
      {submitted && (
        <div className="doc">
          <FileText />
          {submitted.title}
          {badge}
        </div>
      )}
    </>
  ) : null

  // 以发起上传时已显示的对话轮数定位，避免设备时钟与演练时钟混用。
  const entries = groups.map(rows => {
    const first = rows[0]!
    const batchUnfinished = unfinished.has(first.batch)
    const partialCompleted = batchUnfinished
      ? groupPages(rows.filter(row => row.documentId), false)
      : []
    const showPartialCards = batchUnfinished && (
      rows.some(row => row.failed)
      || partialCompleted.some(group => hasRichMaterialCard(group[0]!))
    )
    return {
      order: first.order,
      after: first.after,
      node: (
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
          {!batchUnfinished && report(rows, true)}
          {showPartialCards && partialCompleted.map(group => report(group, true))}
        </div>
      ),
    }
  })

  if (submitted) entries.push({ ...submitted, node: (
    <div className="doc" key={submitted.id}><FileText />{submitted.title}{badge}</div>
  ) })

  const thread = new Map<number, React.ReactNode[]>()
  for (const doc of remainingHydrated) {
    if (!thread.has(0)) thread.set(0, [])
    thread.get(0)!.push(renderHydratedDoc(doc, true))
  }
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
