import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  DISEASE_PACK_ARCHIVE_LIMITS,
  DISEASE_PACK_DATA_SECTION_FILENAMES,
  DISEASE_PACK_DATA_SECTION_SCHEMAS,
  diseasePackChecksumsSchema,
  diseasePackManifestSchema,
  diseasePackSignatureSchema,
  type DiseasePack,
  type DiseasePackDataSectionFilename,
  type DiseasePackFileChecksum,
  type DiseasePackManifest,
  type DiseasePackSignature,
  type DiseasePackTrustLevel,
} from '@clinmesh/contracts/disease-pack'
import {
  DiseasePackValidationError,
  serializeDiseasePackSigningPayload,
  validateAndParseDiseasePack,
} from '@clinmesh/core/disease-pack'
import { z } from 'zod'
import { DiseasePackRuntimeError } from '../domain/errors.ts'

const ROOT_METADATA_FILENAMES = new Set(['manifest.json', 'checksums.json', 'signature.json'])
const FORBIDDEN_PACK_OVERLAY_FILENAMES = new Set(['hospital-overlay.json', 'overlay.json'])
const DATA_SECTION_FILENAME_SET = new Set<string>(DISEASE_PACK_DATA_SECTION_FILENAMES)
const SCRIPT_OR_EXECUTABLE_EXT_RE = /\.(?:[cm]?[jt]s|jsx|tsx|py|sh|rb|php|pl|exe|dll|so|wasm)$/i
const OPERATOR_MODULE_EXT_RE = /\.(?:[cm]?js)$/i
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

// 预留 512 个文件对应的 tar 头部与 512B 对齐填充余量，避免合法满载归档在 gunzip 阶段误杀，
// 同时阻止任意规模 gzip 炸弹在内存中无限解压。
const MAX_TAR_STREAM_BYTES =
  DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes
  + DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount * 1024
  + 1024 * 1024

const MAX_PAX_HEADER_BYTES = 64 * 1024
const MAX_PAX_RECORDS_PER_HEADER = 64
const MAX_PAX_TOTAL_HEADERS = 1024
const MAX_PAX_TOTAL_BYTES = 512 * 1024
const MAX_PAX_VALUE_BYTES = 4096
const MAX_GNU_LONGNAME_BYTES = 4096

const ALLOWED_PAX_KEYS = new Set([
  'atime',
  'ctime',
  'gid',
  'gname',
  'mtime',
  'path',
  'size',
  'uid',
  'uname',
])

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

// 仅在全部文件字节与 SHA-256 校验通过后按内容哈希寻址复用已校验的 DiseasePack 对象，绝不跳过字节校验。
const MAX_VERIFIED_PACK_CACHE_ENTRIES = 64
const verifiedPackByContentHash = new Map<string, DiseasePack>()

export interface LoadedDiseasePackArtifact {
  readonly checksums: readonly DiseasePackFileChecksum[]
  readonly contentHash: string
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly manifest: DiseasePackManifest
  readonly pack: DiseasePack
  readonly signature?: DiseasePackSignature | undefined
  readonly trustLevel: DiseasePackTrustLevel
}

export interface ReadDiseasePackArtifactOptions {
  /** 仅由服务端可信入口显式授予（例如内置官方包发现入口传 `'builtin'`）；普通读取一律默认 `'dev-unsigned'`。 */
  readonly trustLevel?: DiseasePackTrustLevel | undefined
}

export function sha256HexBytes(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 计算专病包 v2 内容哈希：对 `{ manifest, files }` 规范化 JSON 求 SHA-256。 */
export function computeDiseasePackContentHash(
  manifest: DiseasePackManifest,
  files: readonly DiseasePackFileChecksum[],
): string {
  const canonicalPayload = serializeDiseasePackSigningPayload({ files, manifest })
  return sha256HexBytes(canonicalPayload)
}

function rejectArchive(message: string): never {
  throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', message, 422)
}

function rejectSignature(message: string): never {
  throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', message, 422)
}

function rejectSchema(message: string): never {
  throw new DiseasePackValidationError('PACK_SCHEMA_INVALID', message, 400)
}

function decodeStrictUtf8(bytes: Uint8Array, contextLabel: string): string {
  try {
    return utf8FatalDecoder.decode(bytes)
  } catch {
    rejectArchive(`${contextLabel} 包含非法 UTF-8 字节序列`)
  }
}

function parseJsonObjectStrict(bytes: Uint8Array, label: string): Record<string, unknown> {
  const text = decodeStrictUtf8(bytes, label)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    rejectSchema(`${label} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const checked = z.record(z.string(), z.unknown()).safeParse(parsed)
  if (!checked.success) {
    rejectSchema(`${label} must be a JSON object`)
  }
  return checked.data
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function normalizeAndValidateTarPath(rawPath: string, isDirectory: boolean): string | null {
  if (rawPath.length === 0) {
    rejectArchive('归档包含空路径条目')
  }
  if (hasControlChar(rawPath)) {
    rejectArchive(`归档路径包含非法控制字符: ${JSON.stringify(rawPath)}`)
  }
  if (rawPath.includes('\\')) {
    rejectArchive(`归档路径禁止反斜杠: ${rawPath}`)
  }
  if (rawPath.startsWith('/')) {
    rejectArchive(`归档禁止绝对路径: ${rawPath}`)
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(rawPath)) {
    rejectArchive(`归档禁止 Windows 盘符或非 POSIX 绝对路径: ${rawPath}`)
  }

  let normalized = rawPath
  if (isDirectory && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  if (normalized === '.' || normalized === './' || (isDirectory && normalized === '')) {
    return null
  }
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2)
  }
  if (normalized.length === 0) {
    return isDirectory ? null : rejectArchive(`归档包含非法路径: ${rawPath}`)
  }
  if (normalized.startsWith('/') || normalized.endsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(normalized)) {
    rejectArchive(`归档路径格式非法: ${rawPath}`)
  }

  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      rejectArchive(`归档禁止路径穿越或非规范路径段: ${rawPath}`)
    }
    if (WINDOWS_DRIVE_PREFIX_RE.test(segment)) {
      rejectArchive(`归档路径段禁止非 POSIX 盘符形式: ${rawPath}`)
    }
  }
  return normalized
}

function readTarString(header: Uint8Array, offset: number, length: number, label: string): string {
  let end = offset
  const limit = offset + length
  while (end < limit && header[end] !== 0) {
    end += 1
  }
  return decodeStrictUtf8(header.subarray(offset, end), `归档头部 ${label}`)
}

function parseTarNumber(header: Uint8Array, offset: number, length: number, label: string): number {
  const firstByte = header[offset]!
  if ((firstByte & 0x80) !== 0) {
    // GNU base-256 big-endian encoding
    if ((firstByte & 0x40) !== 0) {
      rejectArchive(`归档头部 ${label} 含非法负数`)
    }
    let value = firstByte & 0x7f
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + header[offset + i]!
      if (!Number.isSafeInteger(value)) {
        rejectArchive(`归档头部 ${label} 超出安全整数范围`)
      }
    }
    return value
  }
  const raw = readTarString(header, offset, length, label).trim()
  if (raw.length === 0) return 0
  if (!/^[0-7]+$/.test(raw)) {
    rejectArchive(`归档头部 ${label} 不是合法八进制数: ${raw}`)
  }
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    rejectArchive(`归档头部 ${label} 非法: ${raw}`)
  }
  return parsed
}

function verifyTarHeaderChecksum(header: Uint8Array): void {
  const expected = parseTarNumber(header, 148, 8, 'checksum')
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    rejectArchive(`归档 tar 头部校验和无效（expected=${expected}, actual=${unsignedSum}）`)
  }
}

function isZeroBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false
  }
  return true
}

/** 按字节线性解析 PAX 扩展记录：限制条数、单字段长度、允许字段白名单并强制严格 UTF-8。 */
function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const records: Record<string, string> = {}
  let byteOffset = 0
  let recordCount = 0

  while (byteOffset < data.byteLength) {
    recordCount += 1
    if (recordCount > MAX_PAX_RECORDS_PER_HEADER) {
      rejectArchive(`归档 PAX 扩展头记录数超过上限（最大 ${MAX_PAX_RECORDS_PER_HEADER} 条）`)
    }

    let spaceOffset = byteOffset
    const digitLimit = Math.min(data.byteLength, byteOffset + 12)
    while (spaceOffset < digitLimit && data[spaceOffset] !== 0x20) {
      const b = data[spaceOffset]!
      if (b < 0x30 || b > 0x39) {
        rejectArchive('归档 PAX 扩展头长度字段含非数字字节')
      }
      spaceOffset += 1
    }
    if (spaceOffset === byteOffset || spaceOffset >= data.byteLength || data[spaceOffset] !== 0x20) {
      rejectArchive('归档 PAX 扩展头格式损坏（缺少长度分隔空格）')
    }

    const lenStr = decodeStrictUtf8(data.subarray(byteOffset, spaceOffset), 'PAX 长度')
    const recordByteLen = Number.parseInt(lenStr, 10)
    if (!Number.isSafeInteger(recordByteLen) || recordByteLen < (spaceOffset - byteOffset) + 4) {
      rejectArchive(`归档 PAX 扩展头记录长度非法: ${lenStr}`)
    }
    const recordEnd = byteOffset + recordByteLen
    if (recordEnd > data.byteLength) {
      rejectArchive('归档 PAX 扩展头截断')
    }
    if (data[recordEnd - 1] !== 0x0a) {
      rejectArchive('归档 PAX 扩展头记录未以换行符结束')
    }

    const bodyStart = spaceOffset + 1
    const bodyEnd = recordEnd - 1
    let eqOffset = -1
    for (let i = bodyStart; i < bodyEnd; i += 1) {
      if (data[i] === 0x3d) {
        eqOffset = i
        break
      }
    }
    if (eqOffset === -1 || eqOffset === bodyStart) {
      rejectArchive('归档 PAX 扩展头键值格式无效')
    }

    const valueByteLen = bodyEnd - (eqOffset + 1)
    if (valueByteLen > MAX_PAX_VALUE_BYTES) {
      rejectArchive(`归档 PAX 扩展头字段值超出长度上限（最大 ${MAX_PAX_VALUE_BYTES} 字节）`)
    }

    const key = decodeStrictUtf8(data.subarray(bodyStart, eqOffset), 'PAX 键名')
    if (!ALLOWED_PAX_KEYS.has(key)) {
      rejectArchive(`归档 PAX 扩展头包含不支持的字段: ${key}`)
    }
    if (Object.hasOwn(records, key)) {
      rejectArchive(`归档 PAX 扩展头包含重复字段: ${key}`)
    }

    const value = decodeStrictUtf8(data.subarray(eqOffset + 1, bodyEnd), `PAX 字段 ${key}`)
    records[key] = value
    byteOffset = recordEnd
  }

  return records
}

function registerCaseFoldedPath(
  caseFoldedPaths: Map<string, string>,
  path: string,
  allowExactMatch = false,
): void {
  const lower = path.toLowerCase()
  const existing = caseFoldedPaths.get(lower)
  if (existing !== undefined) {
    if (allowExactMatch && existing === path) return
    if (existing !== path) {
      rejectArchive(`专病包包含仅大小写不同的冲突路径: ${existing} 与 ${path}`)
    }
  } else {
    caseFoldedPaths.set(lower, path)
  }
}

function registerAncestorsAndCheckCollisions(
  normalizedPath: string,
  files: ReadonlyMap<string, Uint8Array>,
  implicitParentDirs: Set<string>,
  caseFoldedPaths: Map<string, string>,
): void {
  const segments = normalizedPath.split('/')
  let prefix = ''
  for (let i = 0; i < segments.length - 1; i += 1) {
    prefix = prefix.length === 0 ? segments[i]! : `${prefix}/${segments[i]!}`
    if (files.has(prefix)) {
      rejectArchive(`归档存在目录与文件同名冲突: ${prefix}`)
    }
    registerCaseFoldedPath(caseFoldedPaths, prefix, true)
    implicitParentDirs.add(prefix)
  }
}

/** 仅在内存中解析并校验 tar 字节流，严禁落盘、严禁符号链接／硬链接／设备文件／路径穿越／尾随数据／超限。 */
function parseTarBufferInMemory(tarBytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>()
  const seenDirs = new Set<string>()
  const implicitParentDirs = new Set<string>()
  const caseFoldedPaths = new Map<string, string>()

  let offset = 0
  let totalFileBytes = 0
  let paxHeaderCount = 0
  let paxTotalBytes = 0

  let hasPendingPax = false
  let pendingPaxPath: string | undefined
  let pendingPaxSize: number | undefined
  let pendingGnuLongName: string | undefined

  while (offset < tarBytes.byteLength) {
    if (offset + 512 > tarBytes.byteLength) {
      rejectArchive('归档 tar 数据被截断（不足 512 字节块）')
    }
    const header = tarBytes.subarray(offset, offset + 512)
    offset += 512

    if (isZeroBytes(header)) {
      if (hasPendingPax || pendingGnuLongName !== undefined) {
        rejectArchive('归档扩展头缺少后续目标条目即到达结束块')
      }
      // 标准 tar 结束为两个连续全零 512B 块，其后仅允许全零填充；任何非零尾随数据必须拒绝。
      if (offset + 512 > tarBytes.byteLength) {
        rejectArchive('归档结束块不完整（缺少第二个 512 字节全零块）')
      }
      const trailing = tarBytes.subarray(offset)
      if (!isZeroBytes(trailing)) {
        rejectArchive('归档结束块后存在非零尾随数据')
      }
      break
    }

    verifyTarHeaderChecksum(header)

    const typeByte = header[156]!
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const headerSize = parseTarNumber(header, 124, 12, 'size')

    const rawNameField = readTarString(header, 0, 100, 'name')
    const rawPrefixField = readTarString(header, 345, 155, 'prefix')
    const combinedHeaderName = rawPrefixField.length > 0 ? `${rawPrefixField}/${rawNameField}` : rawNameField

    // 1. 先识别并处理扩展头类型：扩展头绝不消费上一条目的 PAX size，且不支持链式重复扩展头或全局扩展头。
    if (typeFlag === 'g') {
      rejectArchive('归档禁止 PAX 全局扩展头（type=g）')
    }

    if (typeFlag === 'x') {
      if (hasPendingPax) {
        rejectArchive('归档禁止连续叠加多个 PAX 扩展头（type=x）')
      }
      if (headerSize > MAX_PAX_HEADER_BYTES) {
        rejectArchive(`归档 PAX 扩展头超出单头上限（最大 ${MAX_PAX_HEADER_BYTES} 字节）`)
      }
      paxHeaderCount += 1
      paxTotalBytes += headerSize
      if (paxHeaderCount > MAX_PAX_TOTAL_HEADERS || paxTotalBytes > MAX_PAX_TOTAL_BYTES) {
        rejectArchive('归档 PAX 扩展头累计数量或体积超过上限')
      }
      const paddedHeaderSize = Math.ceil(headerSize / 512) * 512
      if (offset + headerSize > tarBytes.byteLength || offset + paddedHeaderSize > tarBytes.byteLength) {
        rejectArchive('归档 PAX 扩展头数据截断')
      }
      const pax = parsePaxRecords(tarBytes.subarray(offset, offset + headerSize))
      hasPendingPax = true
      if (pax.path !== undefined) pendingPaxPath = pax.path
      if (pax.size !== undefined) {
        if (!/^\d+$/.test(pax.size)) {
          rejectArchive(`归档 PAX size 非法: ${pax.size}`)
        }
        const parsedPaxSize = Number.parseInt(pax.size, 10)
        if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
          rejectArchive(`归档 PAX size 超出安全整数范围: ${pax.size}`)
        }
        pendingPaxSize = parsedPaxSize
      }
      offset += paddedHeaderSize
      continue
    }

    if (typeFlag === 'L') {
      if (pendingGnuLongName !== undefined || hasPendingPax) {
        rejectArchive('归档禁止重复或混合叠加 GNU 长文件名扩展头（type=L）')
      }
      if (headerSize === 0 || headerSize > MAX_GNU_LONGNAME_BYTES) {
        rejectArchive(`归档 GNU 长文件名头大小非法（上限 ${MAX_GNU_LONGNAME_BYTES} 字节）`)
      }
      const paddedHeaderSize = Math.ceil(headerSize / 512) * 512
      if (offset + headerSize > tarBytes.byteLength || offset + paddedHeaderSize > tarBytes.byteLength) {
        rejectArchive('归档 GNU 长文件名头数据截断')
      }
      const longNameBuf = tarBytes.subarray(offset, offset + headerSize)
      pendingGnuLongName = readTarString(longNameBuf, 0, longNameBuf.length, 'GNU LongName')
      offset += paddedHeaderSize
      continue
    }

    // 2. 消费并立即清空仅作用于“下一个条目”的扩展头覆写，避免泄漏到后续条目
    const effectiveRawName = pendingPaxPath ?? pendingGnuLongName ?? combinedHeaderName
    const consumedPaxSize = pendingPaxSize
    hasPendingPax = false
    pendingPaxPath = undefined
    pendingPaxSize = undefined
    pendingGnuLongName = undefined

    if (typeFlag === '1') {
      rejectArchive(`归档禁止硬链接: ${effectiveRawName}`)
    }
    if (typeFlag === '2') {
      rejectArchive(`归档禁止符号链接: ${effectiveRawName}`)
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      rejectArchive(`归档禁止设备文件或命名管道（type=${typeFlag}）: ${effectiveRawName}`)
    }
    if (typeFlag === '5') {
      if (headerSize !== 0 || (consumedPaxSize !== undefined && consumedPaxSize !== 0)) {
        rejectArchive(`归档目录条目含非零数据体: ${effectiveRawName}`)
      }
      const normalizedDir = normalizeAndValidateTarPath(effectiveRawName, true)
      if (normalizedDir !== null) {
        if (seenDirs.has(normalizedDir)) {
          rejectArchive(`归档包含重复目录路径: ${normalizedDir}`)
        }
        if (files.has(normalizedDir)) {
          rejectArchive(`归档存在目录与文件同名冲突: ${normalizedDir}`)
        }
        registerCaseFoldedPath(caseFoldedPaths, normalizedDir, implicitParentDirs.has(normalizedDir))
        registerAncestorsAndCheckCollisions(normalizedDir, files, implicitParentDirs, caseFoldedPaths)
        seenDirs.add(normalizedDir)
      }
      continue
    }
    if (typeFlag !== '0') {
      rejectArchive(`归档包含不支持的条目类型（type=${typeFlag}）: ${effectiveRawName}`)
    }

    // 3. 普通文件条目：此时才应用 PAX size 覆写，并先做单文件体积上限校验再计算对齐块大小
    const effectiveSize = consumedPaxSize ?? headerSize
    const normalizedPath = normalizeAndValidateTarPath(effectiveRawName, false)
    if (normalizedPath === null) {
      rejectArchive(`归档文件路径无效: ${effectiveRawName}`)
    }
    if (files.has(normalizedPath)) {
      rejectArchive(`归档包含重复路径: ${normalizedPath}`)
    }
    if (seenDirs.has(normalizedPath) || implicitParentDirs.has(normalizedPath)) {
      rejectArchive(`归档存在目录与文件同名冲突: ${normalizedPath}`)
    }
    registerCaseFoldedPath(caseFoldedPaths, normalizedPath, false)
    registerAncestorsAndCheckCollisions(normalizedPath, files, implicitParentDirs, caseFoldedPaths)

    if (files.size + 1 > DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount) {
      rejectArchive(`归档文件数超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount} 个）`)
    }
    if (effectiveSize > DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes) {
      rejectArchive(
        `归档单文件 ${normalizedPath} 超过上限（${effectiveSize} > ${DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes} 字节）`,
      )
    }
    totalFileBytes += effectiveSize
    if (totalFileBytes > DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes) {
      rejectArchive(
        `归档解压后总大小超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes} 字节）`,
      )
    }

    const paddedSize = Math.ceil(effectiveSize / 512) * 512
    if (offset + effectiveSize > tarBytes.byteLength || offset + paddedSize > tarBytes.byteLength) {
      rejectArchive(`归档条目 ${normalizedPath} 数据截断`)
    }

    // 拷贝独立切片，避免引用整个 tar 缓冲区
    files.set(normalizedPath, Uint8Array.from(tarBytes.subarray(offset, offset + effectiveSize)))
    offset += paddedSize
  }

  if (hasPendingPax || pendingGnuLongName !== undefined) {
    rejectArchive('归档扩展头缺少后续目标条目')
  }

  return files
}

/**
 * 对内存文件映射执行完整的 v2 制品结构、安全边界与 SHA-256 校验，并产出规范化 `LoadedDiseasePackArtifact`。
 * 所有文件字节均经过强制 SHA-256 校验后才允许命中按内容寻址的解析缓存；绝不提供关闭校验开关。
 */
export function assembleDiseasePackArtifact(
  files: ReadonlyMap<string, Uint8Array>,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  const caseFoldedFilePaths = new Map<string, string>()
  let totalBytes = 0
  if (files.size > DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount) rejectArchive('专病包文件数超过上限')
  for (const [path, bytes] of files) {
    if (bytes.byteLength > DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes) rejectArchive(`专病包单文件超过上限: ${path}`)
    totalBytes += bytes.byteLength
  }
  if (totalBytes > DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes) rejectArchive('专病包总大小超过上限')
  for (const filePath of files.keys()) {
    const normalized = normalizeAndValidateTarPath(filePath, false)
    if (normalized !== filePath) {
      rejectArchive(`专病包文件路径未规范化: ${filePath}`)
    }
    registerCaseFoldedPath(caseFoldedFilePaths, filePath, false)
    const basename = filePath.slice(filePath.lastIndexOf('/') + 1).toLowerCase()
    if (FORBIDDEN_PACK_OVERLAY_FILENAMES.has(basename)) {
      rejectArchive(`专病包制品禁止携带医院叠覆文件（医院叠覆必须独立配置）: ${filePath}`)
    }
  }

  const manifestBytes = files.get('manifest.json')
  if (manifestBytes === undefined) {
    rejectSchema('Disease pack artifact is missing manifest.json')
  }
  const manifestObj = parseJsonObjectStrict(manifestBytes, 'manifest.json')
  const manifestParsed = diseasePackManifestSchema.safeParse(manifestObj)
  if (!manifestParsed.success) {
    const summary = manifestParsed.error.issues
      .slice(0, 5)
      .map(issue => `manifest.${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    rejectSchema(`Invalid manifest.json: ${summary}`)
  }
  const manifest = manifestParsed.data

  // 检查声明算子路径大小写冲突
  const caseFoldedOperatorPaths = new Map<string, string>()
  for (const op of manifest.operators) {
    registerCaseFoldedPath(caseFoldedOperatorPaths, op.entryFile, false)
  }

  const checksumsBytes = files.get('checksums.json')
  if (checksumsBytes === undefined) {
    rejectSchema('Disease pack artifact is missing checksums.json')
  }
  const checksumsObj = parseJsonObjectStrict(checksumsBytes, 'checksums.json')
  const checksumsParsed = diseasePackChecksumsSchema.safeParse(checksumsObj)
  if (!checksumsParsed.success) {
    const summary = checksumsParsed.error.issues
      .slice(0, 5)
      .map(issue => `checksums.${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    rejectSchema(`Invalid checksums.json: ${summary}`)
  }

  const checksumsByPath = new Map<string, string>()
  const caseFoldedChecksums = new Map<string, string>()
  for (const entry of checksumsParsed.data.files) {
    if (ROOT_METADATA_FILENAMES.has(entry.path)) {
      rejectArchive(`checksums.json 不得列出顶层元文件: ${entry.path}`)
    }
    if (checksumsByPath.has(entry.path)) {
      rejectArchive(`checksums.json 包含重复文件路径: ${entry.path}`)
    }
    registerCaseFoldedPath(caseFoldedChecksums, entry.path, false)
    checksumsByPath.set(entry.path, entry.sha256)
  }

  let signature: DiseasePackSignature | undefined
  const signatureBytes = files.get('signature.json')
  if (signatureBytes !== undefined) {
    const signatureObj = parseJsonObjectStrict(signatureBytes, 'signature.json')
    const signatureParsed = diseasePackSignatureSchema.safeParse(signatureObj)
    if (!signatureParsed.success) {
      const summary = signatureParsed.error.issues
        .slice(0, 5)
        .map(issue => `signature.${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      rejectSignature(`Invalid signature.json: ${summary}`)
    }
    signature = signatureParsed.data
    if (manifest.signingKeyId !== null && signature.keyId !== manifest.signingKeyId) {
      rejectSignature(
        `signature.json keyId '${signature.keyId}' does not match manifest.signingKeyId '${manifest.signingKeyId}'`,
      )
    }
  }

  const declaredOperatorFiles = new Map(manifest.operators.map(op => [op.entryFile, op]))

  // 1. 拒绝所有校验清单之外的文件、以及算子目录之外的任何脚本文件
  for (const filePath of files.keys()) {
    if (ROOT_METADATA_FILENAMES.has(filePath)) continue
    if (!checksumsByPath.has(filePath)) {
      rejectArchive(`专病包包含文件校验清单之外的文件: ${filePath}`)
    }
    if (filePath.startsWith('operators/')) {
      if (!OPERATOR_MODULE_EXT_RE.test(filePath) || !declaredOperatorFiles.has(filePath)) {
        rejectArchive(`算子目录包含未在 manifest.operators 中声明的文件: ${filePath}`)
      }
      continue
    }
    if (SCRIPT_OR_EXECUTABLE_EXT_RE.test(filePath)) {
      rejectArchive(`脚本或可执行文件只允许出现在清单声明的 operators/ 目录中: ${filePath}`)
    }
    if (!DATA_SECTION_FILENAME_SET.has(filePath)) {
      rejectArchive(`专病包包含未知数据节或路径: ${filePath}`)
    }
  }

  // 2. 无条件校验 checksums.json 中的每一项 SHA-256 及算子声明中的 SHA-256
  for (const [entryPath, expectedSha256] of checksumsByPath.entries()) {
    const contentBytes = files.get(entryPath)
    if (contentBytes === undefined) {
      rejectSignature(`文件校验清单声明的文件缺失: ${entryPath}`)
    }
    const actualSha256 = sha256HexBytes(contentBytes)
    if (actualSha256 !== expectedSha256) {
      rejectSignature(
        `文件校验和不符 (${entryPath}): expected ${expectedSha256}, actual ${actualSha256}`,
      )
    }
  }

  for (const op of manifest.operators) {
    const opBytes = files.get(op.entryFile)
    if (opBytes === undefined || !checksumsByPath.has(op.entryFile)) {
      rejectSignature(`清单声明的算子文件缺失或未登记校验和: ${op.entryFile}`)
    }
    const actualSha256 = sha256HexBytes(opBytes)
    if (actualSha256 !== op.sha256) {
      rejectSignature(
        `算子 ${op.id}@${op.version} 文件校验和不符 (${op.entryFile}): expected ${op.sha256}, actual ${actualSha256}`,
      )
    }
  }

  const sortedChecksums = [...checksumsParsed.data.files].toSorted((left, right) => (
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  ))
  const contentHash = computeDiseasePackContentHash(manifest, sortedChecksums)

  // 3. 全部字节与校验和通过后，按内容哈希查询或构建已验证的 DiseasePack
  let pack = verifiedPackByContentHash.get(contentHash)
  if (pack === undefined) {
    const assembled: Record<string, unknown> = { manifest }
    for (const sectionFile of DISEASE_PACK_DATA_SECTION_FILENAMES) {
      const sectionBytes = files.get(sectionFile)
      if (sectionBytes === undefined) continue
      const sectionObj = parseJsonObjectStrict(sectionBytes, sectionFile)
      const sectionSchema = DISEASE_PACK_DATA_SECTION_SCHEMAS[sectionFile as DiseasePackDataSectionFilename]
      const parsedSection = sectionSchema.safeParse(sectionObj)
      if (!parsedSection.success) {
        const summary = parsedSection.error.issues
          .slice(0, 5)
          .map(issue => `${sectionFile}#${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')
        rejectSchema(`Disease pack data section validation failed: ${summary}`)
      }
      const sectionData = parsedSection.data as Record<string, unknown>
      for (const [key, value] of Object.entries(sectionData)) {
        if (value === undefined) continue
        if (Object.hasOwn(assembled, key)) {
          rejectSchema(`Duplicate top-level section key '${key}' declared across data section files (${sectionFile})`)
        }
        assembled[key] = value
      }
    }
    pack = validateAndParseDiseasePack(assembled)
    if (verifiedPackByContentHash.size >= MAX_VERIFIED_PACK_CACHE_ENTRIES) {
      const oldestKey = verifiedPackByContentHash.keys().next().value
      if (oldestKey !== undefined) verifiedPackByContentHash.delete(oldestKey)
    }
    verifiedPackByContentHash.set(contentHash, pack)
  }

  // builtin 仅可由服务端可信入口显式授予，普通目录/归档读取一律视为未验签/开发态（验签在 W5-3）
  const trustLevel: DiseasePackTrustLevel = options?.trustLevel ?? 'dev-unsigned'

  const snapshotPack = structuredClone(pack)
  return {
    checksums: sortedChecksums,
    contentHash,
    files,
    manifest: snapshotPack.manifest,
    pack: snapshotPack,
    ...(signature === undefined ? {} : { signature }),
    trustLevel,
  }
}

/** 安全读取单个 tar.gz 专病包归档字节流（全程内存解析，绝不落盘、绝不导入包内脚本）。 */
export function readDiseasePackArchiveBytes(
  archiveBytes: Uint8Array,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  if (archiveBytes.byteLength === 0) {
    rejectArchive('归档文件为空')
  }
  if (archiveBytes.byteLength > DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes) {
    rejectArchive(
      `压缩归档体积超过上限（${archiveBytes.byteLength} > ${DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes} 字节）`,
    )
  }

  let tarBytes: Uint8Array
  try {
    tarBytes = gunzipSync(archiveBytes, { maxOutputLength: MAX_TAR_STREAM_BYTES })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    rejectArchive(`归档解压失败或超出解压体积上限: ${message}`)
  }

  const files = parseTarBufferInMemory(tarBytes)
  return assembleDiseasePackArtifact(files, options)
}

/** 安全读取磁盘上的 tar.gz 专病包归档文件（先检查文件体积上限，再在内存中校验读取）。 */
export function readDiseasePackArchiveFile(
  archivePath: string,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  if (!existsSync(archivePath)) {
    throw new DiseasePackRuntimeError('DISEASE_PACK_ARCHIVE_NOT_FOUND', `Disease pack archive was not found: ${archivePath}`, 404)
  }
  const fileStat = lstatSync(archivePath)
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    rejectArchive(`归档路径必须是普通文件且不能为符号链接: ${archivePath}`)
  }
  if (fileStat.size > DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes) {
    rejectArchive(
      `压缩归档体积超过上限（${fileStat.size} > ${DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes} 字节）`,
    )
  }
  return readDiseasePackArchiveBytes(readFileSync(archivePath), options)
}

/** 安全读取目录形态的 v2 专病包（与归档形态使用相同的校验清单、结构、大小写冲突与安全上限）。 */
export function readDiseasePackDirectoryFiles(dirPath: string): Map<string, Uint8Array> {
  if (!existsSync(dirPath)) {
    throw new DiseasePackRuntimeError('DISEASE_PACK_DIR_NOT_FOUND', `Disease pack directory was not found: ${dirPath}`, 404)
  }
  const rootStat = lstatSync(dirPath)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    rejectArchive(`专病包路径不是目录: ${dirPath}`)
  }

  const files = new Map<string, Uint8Array>()
  const caseFoldedPaths = new Map<string, string>()
  let totalBytes = 0

  const walk = (currentAbsDir: string, relativePrefix: string): void => {
    const entries = readdirSync(currentAbsDir).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const name of entries) {
      if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        rejectArchive(`专病包目录包含非法文件名: ${name}`)
      }
      const absEntry = join(currentAbsDir, name)
      const relEntry = relativePrefix.length === 0 ? name : `${relativePrefix}/${name}`
      const entryStat = lstatSync(absEntry)
      if (entryStat.isSymbolicLink()) {
        rejectArchive(`专病包目录禁止符号链接: ${relEntry}`)
      }
      if (entryStat.isDirectory()) {
        const normalizedDir = normalizeAndValidateTarPath(relEntry, true)
        if (normalizedDir !== null) {
          registerCaseFoldedPath(caseFoldedPaths, normalizedDir, false)
        }
        walk(absEntry, relEntry)
        continue
      }
      if (!entryStat.isFile() || entryStat.nlink > 1) {
        rejectArchive(`专病包目录包含不支持的特殊文件: ${relEntry}`)
      }
      const normalizedFile = normalizeAndValidateTarPath(relEntry, false)
      if (normalizedFile === null) {
        rejectArchive(`专病包目录包含非法文件路径: ${relEntry}`)
      }
      registerCaseFoldedPath(caseFoldedPaths, normalizedFile, false)
      if (files.size + 1 > DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount) {
        rejectArchive(`专病包文件数超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount} 个）`)
      }
      if (entryStat.size > DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes) {
        rejectArchive(
          `专病包单文件 ${normalizedFile} 超过上限（${entryStat.size} > ${DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes} 字节）`,
        )
      }
      totalBytes += entryStat.size
      if (totalBytes > DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes) {
        rejectArchive(
          `专病包总大小超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes} 字节）`,
        )
      }
      files.set(normalizedFile, readFileSync(absEntry))
    }
  }

  walk(dirPath, '')
  return files
}

export function readDiseasePackDirectory(
  dirPath: string,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  return assembleDiseasePackArtifact(readDiseasePackDirectoryFiles(dirPath), options)
}
