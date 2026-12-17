import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PrevisitAttachmentMimeType } from '@clinmesh/contracts/patient-channel'
import type { PrevisitAttachmentStorePort } from '../ports.ts'

const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const EXT_BY_MIME: Readonly<Record<PrevisitAttachmentMimeType, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}

/**
 * Magic-byte verification for patient-uploaded files.
 * Never trusts client-supplied Content-Type or filename extension.
 */
export function sniffPrevisitAttachmentMimeType(bytes: Uint8Array): PrevisitAttachmentMimeType | undefined {
  if (bytes.byteLength < 5) return undefined

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return 'image/png'
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return 'image/webp'
  }

  // PDF: %PDF-
  if (
    bytes[0] === 0x25
    && bytes[1] === 0x50
    && bytes[2] === 0x44
    && bytes[3] === 0x46
    && bytes[4] === 0x2d
  ) {
    return 'application/pdf'
  }

  return undefined
}

export function extensionForPrevisitAttachmentMime(mimeType: PrevisitAttachmentMimeType): string {
  return EXT_BY_MIME[mimeType]
}

/**
 * Zone 2 local filesystem store for patient previsit attachments.
 * Originals stay outside SQLite, Git, logs and model requests. Vision uses a re-encoded copy.
 */
export class DiskPrevisitAttachmentStore implements PrevisitAttachmentStorePort {
  readonly #rootDir: string

  constructor(rootDir: string) {
    this.#rootDir = resolve(rootDir)
  }

  #resolvePath(sessionId: string, attachmentId: string, mimeType: PrevisitAttachmentMimeType): string {
    if (!SAFE_UUID_RE.test(sessionId) || !SAFE_UUID_RE.test(attachmentId)) {
      throw new Error('Invalid previsit attachment identifier')
    }
    const ext = EXT_BY_MIME[mimeType]
    const target = resolve(this.#rootDir, sessionId, `${attachmentId}.${ext}`)
    if (!target.startsWith(`${this.#rootDir}/`) && !target.startsWith(`${this.#rootDir}\\`)) {
      throw new Error('Resolved attachment path escapes store root')
    }
    return target
  }

  save(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
    readonly bytes: Uint8Array
  }): void {
    const filePath = this.#resolvePath(input.sessionId, input.attachmentId, input.mimeType)
    mkdirSync(join(this.#rootDir, input.sessionId), { recursive: true })
    writeFileSync(filePath, input.bytes)
  }

  read(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
  }): Uint8Array | undefined {
    const filePath = this.#resolvePath(input.sessionId, input.attachmentId, input.mimeType)
    if (!existsSync(filePath)) return undefined
    const buf = readFileSync(filePath)
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  remove(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
  }): void {
    const filePath = this.#resolvePath(input.sessionId, input.attachmentId, input.mimeType)
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true })
    }
  }
}
