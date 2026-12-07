import {
  AGENT_ATTACHMENT_IMAGE_MIME_TYPES,
  AGENT_ATTACHMENT_LIMITS,
  type AgentAttachment,
} from '@clinmesh/contracts/agent-sessions'
import { formatFileSize, type FileRejection } from '@clinmesh/ui/components/file-input'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { uploadAgentAttachment } from './agent-sessions-api.ts'

export interface DraftChatAttachment {
  readonly localId: string
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly isImage: boolean
  readonly previewUrl: string | null
  readonly status: 'uploading' | 'ready' | 'error'
  readonly uploaded?: AgentAttachment | undefined
  readonly error?: string | undefined
}

const IMAGE_MIME_SET = new Set<string>(AGENT_ATTACHMENT_IMAGE_MIME_TYPES)
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

let localAttachmentSeq = 0
function nextLocalAttachmentId(): string {
  localAttachmentSeq += 1
  return `draft-att-${localAttachmentSeq}-${Date.now().toString(36)}`
}

function isImageFile(file: File): boolean {
  const mime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (IMAGE_MIME_SET.has(mime)) return true
  if (mime === '' && IMAGE_EXT_RE.test(file.name)) return true
  return false
}

function revokePreviewUrl(url: string | null): void {
  if (url !== null && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export function useChatAttachments(options: { readonly zh: boolean }) {
  const { zh } = options
  const [attachments, setAttachments] = useState<DraftChatAttachment[]>([])
  const [attachmentError, setAttachmentError] = useState<string | null>(null)

  const attachmentsRef = useRef<DraftChatAttachment[]>([])
  attachmentsRef.current = attachments
  const generationRef = useRef(0)
  const abortControllersRef = useRef(new Map<string, AbortController>())

  const clearAttachments = useCallback(() => {
    generationRef.current += 1
    for (const controller of abortControllersRef.current.values()) {
      controller.abort()
    }
    abortControllersRef.current.clear()
    for (const item of attachmentsRef.current) {
      revokePreviewUrl(item.previewUrl)
    }
    setAttachments([])
    setAttachmentError(null)
  }, [])

  useEffect(() => () => {
    generationRef.current += 1
    for (const controller of abortControllersRef.current.values()) {
      controller.abort()
    }
    abortControllersRef.current.clear()
    for (const item of attachmentsRef.current) {
      revokePreviewUrl(item.previewUrl)
    }
  }, [])

  const removeAttachment = useCallback((localId: string) => {
    const controller = abortControllersRef.current.get(localId)
    if (controller !== undefined) {
      controller.abort()
      abortControllersRef.current.delete(localId)
    }
    setAttachments((prev) => {
      const target = prev.find(item => item.localId === localId)
      if (target) revokePreviewUrl(target.previewUrl)
      return prev.filter(item => item.localId !== localId)
    })
  }, [])

  const handleRejections = useCallback((rejections: readonly FileRejection[]) => {
    if (rejections.length === 0) return
    const reasons = new Set(rejections.flatMap(item => item.reasons))
    if (reasons.has('too-many-files')) {
      setAttachmentError(
        zh
          ? `单条消息最多附带 ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} 个图片或文件。`
          : `At most ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} attachments per message.`,
      )
      return
    }
    if (reasons.has('file-too-large')) {
      setAttachmentError(
        zh
          ? `文件超出大小限制（图片上限 ${formatFileSize(AGENT_ATTACHMENT_LIMITS.maxImageBytes)}，文档上限 ${formatFileSize(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes)}）。`
          : `File too large (images max ${formatFileSize(AGENT_ATTACHMENT_LIMITS.maxImageBytes)}, documents max ${formatFileSize(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes)}).`,
      )
      return
    }
    const sampleName = rejections[0]?.file.name ?? ''
    setAttachmentError(
      zh
        ? `暂不支持该文件格式${sampleName ? `（${sampleName}）` : ''}。支持 PNG/JPEG/WebP/GIF 图片与 PDF、CSV/TSV、JSON、Markdown、TXT 等文档。`
        : `Unsupported file type${sampleName ? ` (${sampleName})` : ''}. Supported: PNG/JPEG/WebP/GIF, PDF, CSV/TSV, JSON, Markdown, TXT.`,
    )
  }, [zh])

  const addFiles = useCallback((incoming: readonly File[]) => {
    if (incoming.length === 0) return
    setAttachmentError(null)
    const gen = generationRef.current
    const currentCount = attachmentsRef.current.length
    const remainingSlots = Math.max(0, AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage - currentCount)

    if (remainingSlots === 0) {
      setAttachmentError(
        zh
          ? `单条消息最多附带 ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} 个附件，请先移除部分附件。`
          : `Maximum ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} attachments reached.`,
      )
      return
    }

    const acceptedBatch: File[] = []
    let skippedReason: string | null = null

    for (const file of incoming) {
      if (acceptedBatch.length >= remainingSlots) {
        skippedReason = zh
          ? `单条消息最多附带 ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} 个附件，已忽略超出部分。`
          : `Maximum ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} attachments per message; extra files skipped.`
        break
      }
      if (file.size === 0) {
        skippedReason = zh ? `已忽略空文件「${file.name}」。` : `Skipped empty file "${file.name}".`
        continue
      }
      const image = isImageFile(file)
      const limit = image ? AGENT_ATTACHMENT_LIMITS.maxImageBytes : AGENT_ATTACHMENT_LIMITS.maxDocumentBytes
      if (file.size > limit) {
        skippedReason = zh
          ? `「${file.name}」超出体积上限（${formatFileSize(limit)}）。`
          : `"${file.name}" exceeds the ${formatFileSize(limit)} limit.`
        continue
      }
      acceptedBatch.push(file)
    }

    if (skippedReason !== null) {
      setAttachmentError(skippedReason)
    }
    if (acceptedBatch.length === 0) return

    const stagedItems: DraftChatAttachment[] = acceptedBatch.map((file) => {
      const localId = nextLocalAttachmentId()
      const image = isImageFile(file)
      let previewUrl: string | null = null
      if (image && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        previewUrl = URL.createObjectURL(file)
      }
      return {
        localId,
        name: file.name || (image ? 'pasted-image.png' : 'attachment'),
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        isImage: image,
        previewUrl,
        status: 'uploading',
      }
    })

    setAttachments(prev => [...prev, ...stagedItems])

    for (let i = 0; i < acceptedBatch.length; i += 1) {
      const file = acceptedBatch[i]!
      const staged = stagedItems[i]!
      const controller = new AbortController()
      abortControllersRef.current.set(staged.localId, controller)

      void uploadAgentAttachment(file, controller.signal)
        .then((uploaded) => {
          abortControllersRef.current.delete(staged.localId)
          if (generationRef.current !== gen) {
            revokePreviewUrl(staged.previewUrl)
            return
          }
          setAttachments(prev => prev.map(item => (
            item.localId === staged.localId
              ? {
                  ...item,
                  name: uploaded.name,
                  mimeType: uploaded.mimeType,
                  sizeBytes: uploaded.sizeBytes,
                  isImage: uploaded.kind === 'image',
                  status: 'ready',
                  uploaded,
                  error: undefined,
                }
              : item
          )))
        })
        .catch((err) => {
          abortControllersRef.current.delete(staged.localId)
          if (controller.signal.aborted || generationRef.current !== gen) return
          const msg = err instanceof Error ? err.message : (zh ? '附件上传失败' : 'Attachment upload failed')
          setAttachmentError(msg)
          setAttachments(prev => prev.map(item => (
            item.localId === staged.localId
              ? { ...item, status: 'error', error: msg }
              : item
          )))
        })
    }
  }, [zh])

  const hasUploading = useMemo(
    () => attachments.some(item => item.status === 'uploading'),
    [attachments],
  )
  const readyAttachments = useMemo(
    () => attachments.filter(item => item.status === 'ready' && item.uploaded !== undefined),
    [attachments],
  )
  const readyAttachmentIds = useMemo(
    () => readyAttachments.map(item => item.uploaded!.attachmentId),
    [readyAttachments],
  )
  const hasImageAttachments = useMemo(
    () => attachments.some(item => item.isImage && item.status !== 'error'),
    [attachments],
  )

  return {
    attachments,
    attachmentError,
    clearAttachmentError: useCallback(() => setAttachmentError(null), []),
    addFiles,
    handleRejections,
    removeAttachment,
    clearAttachments,
    hasUploading,
    readyAttachments,
    readyAttachmentIds,
    hasImageAttachments,
  }
}
