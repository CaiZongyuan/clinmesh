import { createHash, createHmac } from 'node:crypto'
import { open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  isSafeRelativePosixPath,
  isSafeSingleSegmentId,
  sha256HexSchema,
} from '@clinmesh/contracts/data-foundation'
import {
  atomicWriteFile,
  atomicWriteStream,
  computeFileSha256AndSize,
  computeSha256Hex,
  isAtomicTempFileName,
  isNotFoundError,
  iterateByteStream,
  openFileReadStream,
  renameWithRetry,
  type ByteStreamInput,
} from './fs-utils.ts'

export {
  atomicWriteFile,
  atomicWriteStream,
  computeFileSha256AndSize,
  computeSha256Hex,
  isAtomicTempFileName,
  openFileReadStream,
  renameWithRetry,
  type ByteStreamInput,
}

export interface BlobObjectMeta {
  readonly key: string
  readonly sha256?: string
  readonly etag?: string
  readonly byteLength: number
  readonly contentType?: string
  readonly updatedAt?: string
}

export interface BlobWriteMeta extends BlobObjectMeta {
  readonly sha256: string
}

export interface BlobRangeResult {
  readonly bytes: Uint8Array
  readonly start: number
  readonly end: number
  readonly totalLength: number
}

export interface BlobListEntry {
  readonly key: string
  readonly byteLength: number
  readonly updatedAt?: string
  readonly etag?: string
}

export interface BlobPutOptions {
  readonly contentType?: string
  readonly expectedSha256?: string
}

export interface BlobStorePort {
  put(key: string, data: Uint8Array, options?: BlobPutOptions): Promise<BlobWriteMeta>
  putStream(key: string, stream: ByteStreamInput, options?: BlobPutOptions): Promise<BlobWriteMeta>
  get(key: string): Promise<Uint8Array>
  getStream(key: string): Promise<ReadableStream<Uint8Array>>
  getRange(key: string, start: number, endInclusive: number): Promise<BlobRangeResult>
  head(key: string): Promise<BlobObjectMeta | undefined>
  delete(key: string): Promise<boolean>
  list(prefix?: string): Promise<BlobListEntry[]>
  verifySha256(key: string, expectedSha256: string): Promise<boolean>
}

export function assertSafeStorageKey(key: string): string {
  if (!isSafeRelativePosixPath(key)) {
    throw new Error(`INVALID_STORAGE_KEY: unsafe storage key "${key}"`)
  }
  return key
}

export function contentAddressedBlobKey(sha256: string): string {
  const normalized = sha256HexSchema.parse(sha256.toLowerCase())
  return `sha256/${normalized.slice(0, 2)}/${normalized}`
}

export class LocalFsBlobStore implements BlobStorePort {
  readonly rootDir: string

  constructor(rootDir = resolve(process.cwd(), '.data/blobs')) {
    this.rootDir = resolve(rootDir)
  }

  #resolveSafePath(key: string): { readonly safeKey: string; readonly absPath: string } {
    const safeKey = assertSafeStorageKey(key)
    const absPath = resolve(this.rootDir, ...safeKey.split('/'))
    const rel = relative(this.rootDir, absPath)
    if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`INVALID_STORAGE_KEY: key "${key}" escapes blob root`)
    }
    return { safeKey, absPath }
  }

  async put(key: string, data: Uint8Array, options?: BlobPutOptions): Promise<BlobWriteMeta> {
    const { safeKey, absPath } = this.#resolveSafePath(key)
    const sha256 = computeSha256Hex(data)
    if (options?.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) {
      throw new Error(
        `BLOB_SHA256_MISMATCH: expected ${options.expectedSha256.toLowerCase()} but computed ${sha256} for "${safeKey}"`,
      )
    }

    await atomicWriteFile(absPath, data)
    const info = await stat(absPath)
    return {
      key: safeKey,
      sha256,
      byteLength: data.byteLength,
      ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
      updatedAt: info.mtime.toISOString(),
    }
  }

  async putStream(key: string, stream: ByteStreamInput, options?: BlobPutOptions): Promise<BlobWriteMeta> {
    const { safeKey, absPath } = this.#resolveSafePath(key)
    const { sha256, byteLength } = await atomicWriteStream(
      absPath,
      stream,
      options?.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : undefined,
    )
    const info = await stat(absPath)
    return {
      key: safeKey,
      sha256,
      byteLength,
      ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
      updatedAt: info.mtime.toISOString(),
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const { absPath } = this.#resolveSafePath(key)
    const buf = await readFile(absPath)
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  async getStream(key: string): Promise<ReadableStream<Uint8Array>> {
    const { absPath } = this.#resolveSafePath(key)
    return openFileReadStream(absPath)
  }

  async getRange(key: string, start: number, endInclusive: number): Promise<BlobRangeResult> {
    if (!Number.isInteger(start) || !Number.isInteger(endInclusive) || start < 0 || endInclusive < start) {
      throw new RangeError(`Invalid byte range [${start}, ${endInclusive}]`)
    }
    const { absPath } = this.#resolveSafePath(key)
    const handle = await open(absPath, 'r')
    try {
      const info = await handle.stat()
      const totalLength = info.size
      if (totalLength === 0 || start >= totalLength) {
        throw new RangeError(`Range start ${start} exceeds blob length ${totalLength} for "${key}"`)
      }
      const clampedEnd = Math.min(endInclusive, totalLength - 1)
      const length = clampedEnd - start + 1
      const buffer = Buffer.alloc(length)
      let totalRead = 0
      while (totalRead < length) {
        const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, start + totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
      }
      return {
        bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, totalRead),
        start,
        end: start + totalRead - 1,
        totalLength,
      }
    } finally {
      await handle.close()
    }
  }

  async head(key: string): Promise<BlobObjectMeta | undefined> {
    const { safeKey, absPath } = this.#resolveSafePath(key)
    try {
      const info = await stat(absPath)
      if (!info.isFile()) return undefined
      const { sha256, byteLength } = await computeFileSha256AndSize(absPath)
      return {
        key: safeKey,
        sha256,
        byteLength,
        updatedAt: info.mtime.toISOString(),
      }
    } catch (error: unknown) {
      if (isNotFoundError(error)) return undefined
      throw error
    }
  }

  async delete(key: string): Promise<boolean> {
    const { absPath } = this.#resolveSafePath(key)
    try {
      await unlink(absPath)
      return true
    } catch (error: unknown) {
      if (isNotFoundError(error)) return false
      throw error
    }
  }

  async list(prefix = ''): Promise<BlobListEntry[]> {
    const normalizedPrefix = prefix.replace(/^\/+/, '')
    if (normalizedPrefix.length > 0 && (normalizedPrefix.includes('..') || normalizedPrefix.includes('\\'))) {
      throw new Error(`INVALID_STORAGE_KEY: unsafe prefix "${prefix}"`)
    }

    const entries: BlobListEntry[] = []
    const walk = async (dir: string): Promise<void> => {
      let dirEntries
      try {
        dirEntries = await readdir(dir, { withFileTypes: true })
      } catch (error: unknown) {
        if (isNotFoundError(error)) return
        throw error
      }

      for (const entry of dirEntries) {
        const fullPath = resolve(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(fullPath)
          continue
        }
        if (!entry.isFile() || isAtomicTempFileName(entry.name)) continue
        const relPosix = relative(this.rootDir, fullPath).split(sep).join('/')
        if (normalizedPrefix.length > 0 && !relPosix.startsWith(normalizedPrefix)) continue
        const info = await stat(fullPath)
        entries.push({
          key: relPosix,
          byteLength: info.size,
          updatedAt: info.mtime.toISOString(),
        })
      }
    }

    await walk(this.rootDir)
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    return entries
  }

  async verifySha256(key: string, expectedSha256: string): Promise<boolean> {
    const { absPath } = this.#resolveSafePath(key)
    try {
      const { sha256 } = await computeFileSha256AndSize(absPath)
      return sha256 === expectedSha256.toLowerCase()
    } catch (error: unknown) {
      if (isNotFoundError(error)) return false
      throw error
    }
  }
}

export interface AwsV4Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | undefined
}

export interface AwsV4SignInput {
  readonly method: string
  readonly url: string | URL
  readonly region: string
  readonly service?: string
  readonly credentials: AwsV4Credentials
  readonly headers?: Readonly<Record<string, string>>
  readonly payload?: Uint8Array | string
  readonly payloadSha256?: string
  readonly timestamp?: Date
}

export interface AwsV4SignedRequest {
  readonly headers: Readonly<Record<string, string>>
  readonly authorization: string
  readonly amzDate: string
  readonly dateStamp: string
  readonly payloadSha256: string
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
}

function awsUriEncode(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString()
  const amzDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function encodeCanonicalPath(pathname: string): string {
  if (pathname === '' || pathname === '/') return '/'
  return pathname
    .split('/')
    .map((segment) => {
      if (segment.length === 0) return ''
      try {
        return awsUriEncode(decodeURIComponent(segment))
      } catch {
        return awsUriEncode(segment)
      }
    })
    .join('/')
}

function encodeCanonicalQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = []
  for (const [key, value] of searchParams.entries()) {
    pairs.push([awsUriEncode(key), awsUriEncode(value)])
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

export function signAwsV4Request(input: AwsV4SignInput): AwsV4SignedRequest {
  const url = typeof input.url === 'string' ? new URL(input.url) : input.url
  const method = input.method.toUpperCase()
  const service = input.service ?? 's3'
  const { amzDate, dateStamp } = formatAmzDate(input.timestamp ?? new Date())
  const payloadSha256 =
    input.payloadSha256
    ?? computeSha256Hex(input.payload ?? new Uint8Array(0))

  const normalizedHeaders = new Map<string, string>()
  if (input.headers !== undefined) {
    for (const [rawName, rawValue] of Object.entries(input.headers)) {
      const name = rawName.toLowerCase().trim()
      if (name === 'authorization') continue
      const normalizedValue = rawValue.trim().replace(/\s+/g, ' ')
      normalizedHeaders.set(name, normalizedValue)
    }
  }
  normalizedHeaders.set('host', url.host)
  normalizedHeaders.set('x-amz-content-sha256', payloadSha256)
  normalizedHeaders.set('x-amz-date', amzDate)
  if (input.credentials.sessionToken !== undefined && input.credentials.sessionToken.length > 0) {
    normalizedHeaders.set('x-amz-security-token', input.credentials.sessionToken)
  }

  const sortedHeaderNames = [...normalizedHeaders.keys()].toSorted()
  const canonicalHeaders = `${sortedHeaderNames.map(name => `${name}:${normalizedHeaders.get(name)!}`).join('\n')}\n`
  const signedHeaders = sortedHeaderNames.join(';')

  const canonicalUri = encodeCanonicalPath(url.pathname)
  const canonicalQuery = encodeCanonicalQuery(url.searchParams)
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join('\n')

  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    computeSha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, input.region)
  const kService = hmacSha256(kRegion, service)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const outgoingHeaders: Record<string, string> = {}
  for (const [name, value] of normalizedHeaders.entries()) {
    if (name === 'host') continue
    outgoingHeaders[name] = value
  }
  outgoingHeaders.authorization = authorization

  return {
    headers: outgoingHeaders,
    authorization,
    amzDate,
    dateStamp,
    payloadSha256,
    canonicalRequest,
    stringToSign,
    signature,
  }
}

export class S3HttpError extends Error {
  readonly status: number
  readonly operation: string

  constructor(operation: string, status: number, detail: string) {
    super(`S3 ${operation} failed (${status}): ${detail}`)
    this.name = 'S3HttpError'
    this.status = status
    this.operation = operation
  }
}

export interface S3BlobStoreOptions {
  readonly endpoint: string
  readonly bucket: string
  readonly region: string
  readonly prefix?: string
  readonly forcePathStyle?: boolean
  readonly credentials: AwsV4Credentials
  readonly fetchImpl?: typeof fetch
  readonly multipartThresholdBytes?: number
  readonly multipartPartSizeBytes?: number
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
    (match, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return '\''
        default: {
          const codePoint = entity.startsWith('#x') || entity.startsWith('#X')
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10)
          return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : match
        }
      }
    },
  )
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const regex = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${tagName}>`)
  const match = regex.exec(xml)
  if (match?.[1] === undefined) return undefined
  return decodeXmlEntities(match[1].trim())
}

function extractAllXmlBlocks(xml: string, tagName: string): string[] {
  const regex = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${tagName}>`, 'g')
  const blocks: string[] = []
  let match: RegExpExecArray | null = regex.exec(xml)
  while (match !== null) {
    if (match[1] !== undefined) blocks.push(match[1])
    match = regex.exec(xml)
  }
  return blocks
}

function toFetchBodyBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  return copy
}

function stripQuotes(value: string): string {
  return value.replace(/^"+|"+$/g, '')
}

async function cancelResponseBody(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel()
  } catch {
    // Ignore cancel errors on already-consumed/closed bodies
  }
}

function parseVerifiedHeaderSha256(headers: Headers): string | undefined {
  const metaSha = headers.get('x-amz-meta-sha256')?.trim().toLowerCase()
  if (metaSha !== undefined && sha256HexSchema.safeParse(metaSha).success) {
    return metaSha
  }
  const checksumHeader = headers.get('x-amz-checksum-sha256')?.trim()
  if (checksumHeader !== undefined && checksumHeader.length > 0) {
    if (sha256HexSchema.safeParse(checksumHeader.toLowerCase()).success) {
      return checksumHeader.toLowerCase()
    }
    const decoded = Buffer.from(checksumHeader, 'base64')
    if (decoded.byteLength === 32) {
      return decoded.toString('hex')
    }
  }
  return undefined
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  const merged = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export class S3BlobStore implements BlobStorePort {
  readonly #endpoint: string
  readonly #bucket: string
  readonly #region: string
  readonly #prefix: string
  readonly #forcePathStyle: boolean
  readonly #credentials: AwsV4Credentials
  readonly #fetchImpl: typeof fetch
  readonly #multipartThresholdBytes: number
  readonly #multipartPartSizeBytes: number

  constructor(options: S3BlobStoreOptions) {
    if (!isSafeSingleSegmentId(options.bucket)) {
      throw new Error(`INVALID_S3_BUCKET: bucket name "${options.bucket}" must be a single path-safe segment`)
    }
    const forcePathStyle = options.forcePathStyle ?? true
    if (!forcePathStyle && !/^[a-z0-9](?:[a-z0-9.-]{1,61}[a-z0-9])?$/.test(options.bucket)) {
      throw new Error(
        `INVALID_S3_BUCKET: bucket name "${options.bucket}" must be a valid DNS hostname label when forcePathStyle is false`,
      )
    }
    const prefix = options.prefix ?? ''
    if (prefix.length > 0) {
      assertSafeStorageKey(prefix)
    }
    this.#endpoint = options.endpoint.replace(/\/+$/, '')
    this.#bucket = options.bucket
    this.#region = options.region
    this.#prefix = prefix
    this.#forcePathStyle = forcePathStyle
    this.#credentials = options.credentials
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
    const multipartThresholdBytes = options.multipartThresholdBytes ?? 8 * 1024 * 1024
    const multipartPartSizeBytes = options.multipartPartSizeBytes ?? 5 * 1024 * 1024
    if (!Number.isInteger(multipartThresholdBytes) || multipartThresholdBytes <= 0) {
      throw new RangeError('S3 multipartThresholdBytes must be a positive integer')
    }
    if (!Number.isInteger(multipartPartSizeBytes) || multipartPartSizeBytes <= 0) {
      throw new RangeError('S3 multipartPartSizeBytes must be a positive integer')
    }
    this.#multipartThresholdBytes = multipartThresholdBytes
    this.#multipartPartSizeBytes = multipartPartSizeBytes
  }

  #fullObjectKey(key: string): string {
    const safeKey = assertSafeStorageKey(key)
    return this.#prefix.length > 0 ? `${this.#prefix}/${safeKey}` : safeKey
  }

  #stripPrefix(fullKey: string): string {
    if (this.#prefix.length === 0) return fullKey
    const prefixWithSlash = `${this.#prefix}/`
    return fullKey.startsWith(prefixWithSlash) ? fullKey.slice(prefixWithSlash.length) : fullKey
  }

  #buildUrl(objectKey?: string, query?: Readonly<Record<string, string>>): URL {
    const base = new URL(this.#endpoint)
    const encodedKey = objectKey !== undefined && objectKey.length > 0
      ? objectKey.split('/').map(awsUriEncode).join('/')
      : ''

    if (this.#forcePathStyle) {
      const basePath = base.pathname.replace(/\/+$/, '')
      base.pathname = encodedKey.length > 0
        ? `${basePath}/${awsUriEncode(this.#bucket)}/${encodedKey}`
        : `${basePath}/${awsUriEncode(this.#bucket)}`
    } else {
      base.hostname = `${this.#bucket}.${base.hostname}`
      const basePath = base.pathname.replace(/\/+$/, '')
      base.pathname = encodedKey.length > 0 ? `${basePath}/${encodedKey}` : `${basePath || '/'}`
    }

    if (query !== undefined) {
      for (const [k, v] of Object.entries(query)) {
        base.searchParams.set(k, v)
      }
    }
    return base
  }

  async #signedFetch(
    method: string,
    url: URL,
    options?: {
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: Uint8Array | string
    },
  ): Promise<Response> {
    const signed = signAwsV4Request({
      method,
      url,
      region: this.#region,
      service: 's3',
      credentials: this.#credentials,
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
      ...(options?.body !== undefined ? { payload: options.body } : {}),
    })
    const init: RequestInit = {
      method,
      headers: signed.headers,
    }
    if (options?.body !== undefined) {
      init.body = typeof options.body === 'string'
        ? options.body
        : toFetchBodyBytes(options.body)
    }
    return this.#fetchImpl(url.toString(), init)
  }

  async #initiateMultipart(fullKey: string, headers: Readonly<Record<string, string>>): Promise<string> {
    const initUrl = this.#buildUrl(fullKey, { uploads: '' })
    const initResp = await this.#signedFetch('POST', initUrl, { headers })
    if (!initResp.ok) {
      await cancelResponseBody(initResp)
      throw new S3HttpError('InitiateMultipartUpload', initResp.status, `for "${fullKey}"`)
    }
    const initXml = await initResp.text()
    const uploadId = extractXmlTag(initXml, 'UploadId')
    if (uploadId === undefined || uploadId.length === 0) {
      throw new Error(`S3 InitiateMultipartUpload response missing <UploadId> for "${fullKey}"`)
    }
    return uploadId
  }

  async #uploadPart(fullKey: string, uploadId: string, partNumber: number, chunk: Uint8Array): Promise<string> {
    const partUrl = this.#buildUrl(fullKey, {
      partNumber: String(partNumber),
      uploadId,
    })
    const partResp = await this.#signedFetch('PUT', partUrl, { body: chunk })
    const etag = partResp.headers.get('etag')?.trim()
    await cancelResponseBody(partResp)
    if (!partResp.ok) {
      throw new S3HttpError(`UploadPart #${partNumber}`, partResp.status, `for "${fullKey}"`)
    }
    if (etag === undefined || etag.length === 0) {
      throw new Error(`S3 UploadPart #${partNumber} response missing ETag header for "${fullKey}"`)
    }
    return etag
  }

  async #completeMultipart(
    fullKey: string,
    uploadId: string,
    parts: readonly { readonly partNumber: number; readonly etag: string }[],
  ): Promise<void> {
    const completeXml = [
      '<CompleteMultipartUpload>',
      ...parts.map(
        part => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
      ),
      '</CompleteMultipartUpload>',
    ].join('')

    const completeUrl = this.#buildUrl(fullKey, { uploadId })
    const completeResp = await this.#signedFetch('POST', completeUrl, {
      headers: { 'content-type': 'application/xml' },
      body: completeXml,
    })
    const completeXmlBody = await completeResp.text()
    if (!completeResp.ok) {
      throw new S3HttpError('CompleteMultipartUpload', completeResp.status, `for "${fullKey}"`)
    }
    const errorBlock = extractXmlTag(completeXmlBody, 'Error')
    if (errorBlock !== undefined) {
      const code = extractXmlTag(completeXmlBody, 'Code') ?? 'UnknownError'
      const message = extractXmlTag(completeXmlBody, 'Message') ?? 'CompleteMultipartUpload failed'
      throw new Error(`S3 CompleteMultipartUpload error (${code}) for "${fullKey}": ${message}`)
    }
  }

  async #abortMultipart(fullKey: string, uploadId: string): Promise<void> {
    const abortUrl = this.#buildUrl(fullKey, { uploadId })
    const resp = await this.#signedFetch('DELETE', abortUrl).catch(() => undefined)
    if (resp !== undefined) await cancelResponseBody(resp)
  }

  async #multipartPut(
    fullKey: string,
    data: Uint8Array,
    sha256: string,
    contentType?: string,
  ): Promise<void> {
    const initHeaders: Record<string, string> = {
      'x-amz-meta-sha256': sha256,
    }
    if (contentType !== undefined) initHeaders['content-type'] = contentType

    const uploadId = await this.#initiateMultipart(fullKey, initHeaders)
    const parts: { partNumber: number; etag: string }[] = []
    try {
      let partNumber = 1
      for (let offset = 0; offset < data.byteLength; offset += this.#multipartPartSizeBytes) {
        const end = Math.min(offset + this.#multipartPartSizeBytes, data.byteLength)
        const chunk = data.subarray(offset, end)
        const etag = await this.#uploadPart(fullKey, uploadId, partNumber, chunk)
        parts.push({ partNumber, etag })
        partNumber += 1
      }
      await this.#completeMultipart(fullKey, uploadId, parts)
    } catch (error: unknown) {
      await this.#abortMultipart(fullKey, uploadId)
      throw error
    }
  }

  async put(key: string, data: Uint8Array, options?: BlobPutOptions): Promise<BlobWriteMeta> {
    const safeKey = assertSafeStorageKey(key)
    const sha256 = computeSha256Hex(data)
    if (options?.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) {
      throw new Error(
        `BLOB_SHA256_MISMATCH: expected ${options.expectedSha256.toLowerCase()} but computed ${sha256} for "${safeKey}"`,
      )
    }

    const fullKey = this.#fullObjectKey(safeKey)
    if (data.byteLength > 0 && data.byteLength >= this.#multipartThresholdBytes) {
      await this.#multipartPut(fullKey, data, sha256, options?.contentType)
    } else {
      const headers: Record<string, string> = {
        'x-amz-meta-sha256': sha256,
      }
      if (options?.contentType !== undefined) headers['content-type'] = options.contentType

      const url = this.#buildUrl(fullKey)
      const resp = await this.#signedFetch('PUT', url, { headers, body: data })
      await cancelResponseBody(resp)
      if (!resp.ok) {
        throw new S3HttpError('PutObject', resp.status, `for "${safeKey}"`)
      }
    }

    return {
      key: safeKey,
      sha256,
      byteLength: data.byteLength,
      ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
      updatedAt: new Date().toISOString(),
    }
  }

  async putStream(key: string, stream: ByteStreamInput, options?: BlobPutOptions): Promise<BlobWriteMeta> {
    const safeKey = assertSafeStorageKey(key)
    const fullKey = this.#fullObjectKey(safeKey)
    const hash = createHash('sha256')

    let pendingChunks: Uint8Array[] = []
    let pendingBytes = 0
    let totalBytes = 0
    let uploadId: string | undefined
    let partNumber = 1
    const parts: { partNumber: number; etag: string }[] = []

    const flushPart = async (exactPartBytes: Uint8Array): Promise<void> => {
      if (uploadId === undefined) {
        const initHeaders: Record<string, string> = {}
        if (options?.contentType !== undefined) initHeaders['content-type'] = options.contentType
        if (options?.expectedSha256 !== undefined) {
          initHeaders['x-amz-meta-sha256'] = options.expectedSha256.toLowerCase()
        }
        uploadId = await this.#initiateMultipart(fullKey, initHeaders)
      }
      const etag = await this.#uploadPart(fullKey, uploadId, partNumber, exactPartBytes)
      parts.push({ partNumber, etag })
      partNumber += 1
    }

    try {
      for await (const chunk of iterateByteStream(stream)) {
        hash.update(chunk)
        totalBytes += chunk.byteLength
        pendingChunks.push(chunk)
        pendingBytes += chunk.byteLength

        const shouldStreamMultipart =
          uploadId !== undefined
          || totalBytes >= this.#multipartThresholdBytes

        if (shouldStreamMultipart && pendingBytes >= this.#multipartPartSizeBytes) {
          let merged = concatUint8Arrays(pendingChunks, pendingBytes)
          pendingChunks = []
          pendingBytes = 0

          while (merged.byteLength >= this.#multipartPartSizeBytes) {
            const part = merged.subarray(0, this.#multipartPartSizeBytes)
            await flushPart(part)
            merged = merged.subarray(this.#multipartPartSizeBytes)
          }

          if (merged.byteLength > 0) {
            pendingChunks.push(merged)
            pendingBytes = merged.byteLength
          }
        }
      }

      const sha256 = hash.digest('hex')
      if (options?.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) {
        throw new Error(
          `BLOB_SHA256_MISMATCH: expected ${options.expectedSha256.toLowerCase()} but computed ${sha256} for "${safeKey}"`,
        )
      }

      if (uploadId === undefined) {
        const merged = concatUint8Arrays(pendingChunks, pendingBytes)
        return await this.put(safeKey, merged, {
          ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
          expectedSha256: sha256,
        })
      }

      if (pendingBytes > 0) {
        await flushPart(concatUint8Arrays(pendingChunks, pendingBytes))
      }
      await this.#completeMultipart(fullKey, uploadId, parts)

      return {
        key: safeKey,
        sha256,
        byteLength: totalBytes,
        ...(options?.contentType !== undefined ? { contentType: options.contentType } : {}),
        updatedAt: new Date().toISOString(),
      }
    } catch (error: unknown) {
      if (uploadId !== undefined) {
        await this.#abortMultipart(fullKey, uploadId)
      }
      throw error
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const safeKey = assertSafeStorageKey(key)
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('GET', url)
    if (!resp.ok) {
      await cancelResponseBody(resp)
      throw new S3HttpError('GetObject', resp.status, `for "${safeKey}"`)
    }
    return new Uint8Array(await resp.arrayBuffer())
  }

  async getStream(key: string): Promise<ReadableStream<Uint8Array>> {
    const safeKey = assertSafeStorageKey(key)
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('GET', url)
    if (!resp.ok) {
      await cancelResponseBody(resp)
      throw new S3HttpError('GetObject', resp.status, `for "${safeKey}"`)
    }
    if (resp.body !== null) {
      return resp.body
    }
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
  }

  async getRange(key: string, start: number, endInclusive: number): Promise<BlobRangeResult> {
    if (!Number.isInteger(start) || !Number.isInteger(endInclusive) || start < 0 || endInclusive < start) {
      throw new RangeError(`Invalid byte range [${start}, ${endInclusive}]`)
    }
    const safeKey = assertSafeStorageKey(key)
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('GET', url, {
      headers: { range: `bytes=${start}-${endInclusive}` },
    })
    if (resp.status === 416) {
      await cancelResponseBody(resp)
      throw new RangeError(`Range [${start}, ${endInclusive}] not satisfiable for "${safeKey}" (HTTP 416)`)
    }
    if (resp.status !== 206 && resp.status !== 200) {
      await cancelResponseBody(resp)
      throw new S3HttpError('GetObject Range', resp.status, `for "${safeKey}"`)
    }
    const bytes = new Uint8Array(await resp.arrayBuffer())
    const contentRange = resp.headers.get('content-range')
    if (contentRange !== null) {
      const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim())
      if (match !== null) {
        const rangeStart = Number(match[1])
        const rangeEnd = Number(match[2])
        const totalLength = match[3] === '*' ? rangeEnd + 1 : Number(match[3])
        return { bytes, start: rangeStart, end: rangeEnd, totalLength }
      }
    }
    if (resp.status === 200) {
      if (bytes.byteLength === 0 || start >= bytes.byteLength) {
        throw new RangeError(`Range start ${start} exceeds blob length ${bytes.byteLength} for "${safeKey}"`)
      }
      const clampedEnd = Math.min(endInclusive, bytes.byteLength - 1)
      const sliced = bytes.slice(start, clampedEnd + 1)
      return {
        bytes: sliced,
        start,
        end: clampedEnd,
        totalLength: bytes.byteLength,
      }
    }
    return {
      bytes,
      start,
      end: start + bytes.byteLength - 1,
      totalLength: bytes.byteLength,
    }
  }

  async head(key: string): Promise<BlobObjectMeta | undefined> {
    const safeKey = assertSafeStorageKey(key)
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('HEAD', url)
    await cancelResponseBody(resp)
    if (resp.status === 404) return undefined
    if (!resp.ok) {
      throw new S3HttpError('HeadObject', resp.status, `for "${safeKey}"`)
    }

    const contentLengthHeader = resp.headers.get('content-length')
    const byteLength = contentLengthHeader !== null ? Number(contentLengthHeader) : 0
    const verifiedSha256 = parseVerifiedHeaderSha256(resp.headers)
    const etag = resp.headers.get('etag')
    const contentType = resp.headers.get('content-type')
    const lastModified = resp.headers.get('last-modified')
    const parsedLastModified = lastModified !== null ? new Date(lastModified) : undefined
    const updatedAt = parsedLastModified !== undefined && !Number.isNaN(parsedLastModified.getTime())
      ? parsedLastModified.toISOString()
      : undefined

    return {
      key: safeKey,
      ...(verifiedSha256 !== undefined ? { sha256: verifiedSha256 } : {}),
      ...(etag !== null ? { etag: stripQuotes(etag) } : {}),
      byteLength: Number.isFinite(byteLength) ? byteLength : 0,
      ...(contentType !== null ? { contentType } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    }
  }

  async delete(key: string): Promise<boolean> {
    const safeKey = assertSafeStorageKey(key)
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('DELETE', url)
    await cancelResponseBody(resp)
    if (resp.status === 404) return false
    if (!resp.ok) {
      throw new S3HttpError('DeleteObject', resp.status, `for "${safeKey}"`)
    }
    return true
  }

  async list(prefix = ''): Promise<BlobListEntry[]> {
    const normalizedPrefix = prefix.replace(/^\/+/, '')
    const fullPrefix = this.#prefix.length > 0
      ? (normalizedPrefix.length > 0 ? `${this.#prefix}/${normalizedPrefix}` : `${this.#prefix}/`)
      : normalizedPrefix

    const entries: BlobListEntry[] = []
    const seenTokens = new Set<string>()
    let continuationToken: string | undefined

    while (true) {
      const query: Record<string, string> = { 'list-type': '2' }
      if (fullPrefix.length > 0) query.prefix = fullPrefix
      if (continuationToken !== undefined) query['continuation-token'] = continuationToken

      const url = this.#buildUrl(undefined, query)
      const resp = await this.#signedFetch('GET', url)
      if (!resp.ok) {
        await cancelResponseBody(resp)
        throw new S3HttpError('ListObjectsV2', resp.status, `prefix "${fullPrefix}"`)
      }
      const xml = await resp.text()
      for (const block of extractAllXmlBlocks(xml, 'Contents')) {
        const rawKey = extractXmlTag(block, 'Key')
        if (rawKey === undefined) continue
        const sizeStr = extractXmlTag(block, 'Size')
        const lastModified = extractXmlTag(block, 'LastModified')
        const etag = extractXmlTag(block, 'ETag')
        entries.push({
          key: this.#stripPrefix(rawKey),
          byteLength: sizeStr !== undefined ? Number(sizeStr) : 0,
          ...(lastModified !== undefined ? { updatedAt: lastModified } : {}),
          ...(etag !== undefined ? { etag: stripQuotes(etag) } : {}),
        })
      }

      const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true'
      const nextToken = extractXmlTag(xml, 'NextContinuationToken')
      if (!isTruncated || nextToken === undefined || nextToken.length === 0) {
        break
      }
      if (seenTokens.has(nextToken)) {
        throw new Error(`S3_LIST_PAGINATION_LOOP: duplicate NextContinuationToken "${nextToken}"`)
      }
      seenTokens.add(nextToken)
      continuationToken = nextToken
    }

    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    return entries
  }

  async verifySha256(key: string, expectedSha256: string): Promise<boolean> {
    const safeKey = assertSafeStorageKey(key)
    const normalizedExpected = expectedSha256.toLowerCase()
    const url = this.#buildUrl(this.#fullObjectKey(safeKey))
    const resp = await this.#signedFetch('GET', url)
    if (resp.status === 404) {
      await cancelResponseBody(resp)
      return false
    }
    if (!resp.ok) {
      await cancelResponseBody(resp)
      throw new S3HttpError('GetObject', resp.status, `during verifySha256 for "${safeKey}"`)
    }

    const hash = createHash('sha256')
    if (resp.body !== null) {
      for await (const chunk of iterateByteStream(resp.body)) {
        hash.update(chunk)
      }
    } else {
      hash.update(new Uint8Array(await resp.arrayBuffer()))
    }
    return hash.digest('hex') === normalizedExpected
  }
}
