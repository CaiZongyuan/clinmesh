import {
  PREVISIT_MAX_ATTACHMENT_BYTES,
  type PrevisitAttachmentKind,
} from '@clinmesh/contracts/patient-channel'

const MAX_IMAGE_EDGE = 1600
const JPEG_QUALITY = 0.82

export const PREVISIT_ATTACHMENT_KIND_META: Readonly<
  Record<PrevisitAttachmentKind, { readonly shortLabel: string; readonly title: string; readonly desc: string }>
> = {
  'lab-report': {
    shortLabel: '报告',
    title: '外院报告 / 化验单 / PDF',
    desc: '拍照或上传 PDF，免手打检验数字',
  },
  'medication-box': {
    shortLabel: '药盒',
    title: '药盒 / 处方照片',
    desc: '拍正在吃的药盒，免手输药名',
  },
  'symptom-photo': {
    shortLabel: '患处',
    title: '患处 / 皮疹照片',
    desc: '皮肤红疹、肿胀或舌苔外观',
  },
  other: {
    shortLabel: '资料',
    title: '其他补充资料',
    desc: '图片或 PDF 文档',
  },
}

export function formatAttachmentSize(bytes?: number): string {
  if (bytes === undefined || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isSupportedAttachmentFile(file: File): boolean {
  const type = file.type.toLowerCase()
  if (
    type === 'image/jpeg'
    || type === 'image/jpg'
    || type === 'image/png'
    || type === 'image/webp'
    || type === 'application/pdf'
  ) {
    return true
  }
  return /\.(?:jpe?g|png|webp|pdf)$/i.test(file.name)
}

async function compressAndStripImageExif(file: File): Promise<File> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return file
  }
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('image-load-failed'))
      element.src = objectUrl
    })
    const naturalW = img.naturalWidth || img.width
    const naturalH = img.naturalHeight || img.height
    if (naturalW <= 0 || naturalH <= 0) return file

    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(naturalW, naturalH))
    const width = Math.max(1, Math.round(naturalW * scale))
    const height = Math.max(1, Math.round(naturalH * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(img, 0, 0, width, height)

    const blob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob !== 'function') {
        resolve(null)
        return
      }
      canvas.toBlob(result => resolve(result), 'image/jpeg', JPEG_QUALITY)
    })
    if (blob === null || blob.size === 0) return file
    const baseName = file.name.replace(/\.[^.]+$/u, '') || 'photo'
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' })
  } catch {
    return file
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

export async function preparePrevisitAttachmentFile(
  rawFile: File,
): Promise<{ readonly ok: true; readonly file: File; readonly strippedExif: boolean } | { readonly ok: false; readonly error: string }> {
  if (!isSupportedAttachmentFile(rawFile)) {
    return { ok: false, error: '仅支持 JPG、PNG、WebP 图片或 PDF 文件' }
  }
  if (rawFile.size === 0) {
    return { ok: false, error: '选择的文件为空，请重新选择' }
  }

  let prepared = rawFile
  let strippedExif = false
  if (rawFile.type.toLowerCase().startsWith('image/') || /\.(?:jpe?g|png|webp)$/i.test(rawFile.name)) {
    prepared = await compressAndStripImageExif(rawFile)
    strippedExif = prepared !== rawFile
  }

  if (prepared.size > PREVISIT_MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: '单个附件不能超过 5 MB，请压缩后再试' }
  }

  return { ok: true, file: prepared, strippedExif }
}
