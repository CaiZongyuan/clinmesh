import { useEffect, useRef, useState } from 'react'
import type {
  PrevisitAttachmentRef,
  PrevisitRecognitionInput,
  PrevisitRecognitionResult,
} from '@clinmesh/contracts/patient-channel'

export type RecognizeAttachment = (input: PrevisitRecognitionInput, signal: AbortSignal) => Promise<PrevisitRecognitionResult>

export interface AttachmentPreview {
  readonly url: string
  readonly visionAllowed: boolean
}

export function useAttachmentPreviews(
  attachments: readonly PrevisitAttachmentRef[],
  load: ((id: string) => Promise<AttachmentPreview | undefined>) | undefined,
  requestedId?: string | null,
) {
  const [previews, setPreviews] = useState<Record<string, AttachmentPreview | null>>({})
  const [refresh, setRefresh] = useState(0)
  const cache = useRef(new Map<string, AttachmentPreview | null>())
  useEffect(() => () => {
    for (const entry of cache.current.values()) if (entry) URL.revokeObjectURL(entry.url)
    cache.current.clear()
  }, [])

  useEffect(() => {
    if (!load) return
    let cancelled = false
    const ids = new Set(attachments.map(item => item.attachmentId))
    let removed = false
    for (const [id, entry] of cache.current) {
      if (ids.has(id)) continue
      if (entry) URL.revokeObjectURL(entry.url)
      cache.current.delete(id)
      removed = true
    }
    if (removed) setPreviews(Object.fromEntries(cache.current))
    for (const id of ids) {
      if (requestedId !== undefined && requestedId !== id) continue
      if (cache.current.has(id)) continue
      void load(id).catch(() => undefined).then(preview => {
        if (cancelled) {
          if (preview) URL.revokeObjectURL(preview.url)
          return
        }
        cache.current.set(id, preview ?? null)
        setPreviews(Object.fromEntries(cache.current))
      })
    }
    return () => { cancelled = true }
  }, [attachments, load, refresh, requestedId])
  function reloadPreview(id: string) {
    if (cache.current.get(id) !== null) return
    cache.current.delete(id)
    setPreviews(Object.fromEntries(cache.current))
    setRefresh(value => value + 1)
  }
  return { previews, reloadPreview }
}

export function canRecognize(attachment: PrevisitAttachmentRef) {
  return attachment.mimeType?.startsWith('image/') &&
    (attachment.kind === 'report-or-medication' || attachment.kind === 'lab-report' || attachment.kind === 'medication-box')
}
