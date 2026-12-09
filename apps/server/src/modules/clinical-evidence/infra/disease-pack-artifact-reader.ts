import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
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

// 预留 512 个文件对应的 tar 头部与 512B 对齐填充余量，避免合法满载归档在 gunzip 阶段误杀，
// 同时阻止任意规模 gzip 炸弹在内存中无限解压。
const MAX_TAR_STREAM_BYTES =
  DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes
  + DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount * 1024
  + 64 * 1024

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
  readonly trustLevel?: DiseasePackTrustLevel | undefined
  readonly verifyChecksums?: boolean | undefined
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

function parseJsonObjectStrict(bytes: Uint8Array, label: string): Record<string, unknown> {
  const text = Buffer.from(bytes).toString('utf8')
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
  if (normalized.startsWith('/') || normalized.endsWith('/')) {
    rejectArchive(`归档路径格式非法: ${rawPath}`)
  }

  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      rejectArchive(`归档禁止路径穿越或非规范路径段: ${rawPath}`)
    }
  }
  return normalized
}

function readTarString(header: Uint8Array, offset: number, length: number): string {
  let end = offset
  const limit = offset + length
  while (end < limit && header[end] !== 0) {
    end += 1
  }
  return Buffer.from(header.subarray(offset, end)).toString('utf8')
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
  const raw = readTarString(header, offset, length).trim()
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

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const text = Buffer.from(data).toString('utf8')
  const records: Record<string, string> = {}
  let cursor = 0
  while (cursor < text.length) {
    const spaceIdx = text.indexOf(' ', cursor)
    if (spaceIdx === -1) {
      rejectArchive('归档 PAX 扩展头格式损坏')
    }
    const lenStr = text.slice(cursor, spaceIdx)
    if (!/^\d+$/.test(lenStr)) {
      rejectArchive('归档 PAX 扩展头长度字段非法')
    }
    const recordByteLen = Number.parseInt(lenStr, 10)
    if (recordByteLen <= 0) {
      rejectArchive('归档 PAX 扩展头长度必须为正数')
    }
    const recordBytes = Buffer.from(text.slice(cursor), 'utf8')
    if (recordByteLen > recordBytes.length) {
      rejectArchive('归档 PAX 扩展头截断')
    }
    const recordText = recordBytes.subarray(0, recordByteLen).toString('utf8')
    const eqIdx = recordText.indexOf('=', spaceIdx - cursor + 1)
    if (eqIdx === -1 || !recordText.endsWith('\n')) {
      rejectArchive('归档 PAX 扩展头键值格式无效')
    }
    const key = recordText.slice(spaceIdx - cursor + 1, eqIdx)
    const value = recordText.slice(eqIdx + 1, -1)
    records[key] = value
    cursor += recordText.length
  }
  return records
}

/** 仅在内存中解析并校验 tar 字节流，严禁落盘、严禁符号链接／硬链接／设备文件／路径穿越／超限。 */
function parseTarBufferInMemory(tarBytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>()
  let offset = 0
  let totalFileBytes = 0
  let nextPaxPath: string | undefined
  let nextPaxSize: number | undefined
  let nextGnuLongName: string | undefined

  while (offset < tarBytes.byteLength) {
    if (offset + 512 > tarBytes.byteLength) {
      rejectArchive('归档 tar 数据被截断（不足 512 字节块）')
    }
    const header = tarBytes.subarray(offset, offset + 512)
    offset += 512

    if (isZeroBlock(header)) {
      // 标准 tar 结尾为两个连续全零块；允许结尾全零填充
      if (offset + 512 <= tarBytes.byteLength && isZeroBlock(tarBytes.subarray(offset, offset + 512))) {
        break
      }
      continue
    }

    verifyTarHeaderChecksum(header)

    const typeByte = header[156]!
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const headerSize = parseTarNumber(header, 124, 12, 'size')
    const effectiveSize = nextPaxSize ?? headerSize

    const rawNameField = readTarString(header, 0, 100)
    const rawPrefixField = readTarString(header, 345, 155)
    const combinedHeaderName = rawPrefixField.length > 0 ? `${rawPrefixField}/${rawNameField}` : rawNameField
    const effectiveRawName = nextPaxPath ?? nextGnuLongName ?? combinedHeaderName

    const paddedSize = Math.ceil(effectiveSize / 512) * 512
    if (offset + effectiveSize > tarBytes.byteLength || offset + paddedSize > tarBytes.byteLength) {
      rejectArchive(`归档条目 ${effectiveRawName} 数据截断`)
    }

    if (typeFlag === 'x') {
      if (effectiveSize > 64 * 1024) {
        rejectArchive('归档 PAX 扩展头超出大小上限')
      }
      const pax = parsePaxRecords(tarBytes.subarray(offset, offset + effectiveSize))
      if (pax.path !== undefined) nextPaxPath = pax.path
      if (pax.size !== undefined) {
        if (!/^\d+$/.test(pax.size)) rejectArchive(`归档 PAX size 非法: ${pax.size}`)
        nextPaxSize = Number.parseInt(pax.size, 10)
      }
      offset += paddedSize
      continue
    }

    if (typeFlag === 'g') {
      if (effectiveSize > 64 * 1024) {
        rejectArchive('归档 PAX 全局扩展头超出大小上限')
      }
      offset += paddedSize
      continue
    }

    if (typeFlag === 'L') {
      if (effectiveSize > 64 * 1024) {
        rejectArchive('归档 GNU 长文件名头超出大小上限')
      }
      const longNameBuf = tarBytes.subarray(offset, offset + effectiveSize)
      nextGnuLongName = readTarString(longNameBuf, 0, longNameBuf.length)
      offset += paddedSize
      continue
    }

    // 重置单条目扩展头，避免泄漏到后续条目
    nextPaxPath = undefined
    nextPaxSize = undefined
    nextGnuLongName = undefined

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
      if (effectiveSize !== 0) {
        rejectArchive(`归档目录条目含非零数据体: ${effectiveRawName}`)
      }
      normalizeAndValidateTarPath(effectiveRawName, true)
      offset += paddedSize
      continue
    }
    if (typeFlag !== '0') {
      rejectArchive(`归档包含不支持的条目类型（type=${typeFlag}）: ${effectiveRawName}`)
    }

    const normalizedPath = normalizeAndValidateTarPath(effectiveRawName, false)
    if (normalizedPath === null) {
      rejectArchive(`归档文件路径无效: ${effectiveRawName}`)
    }
    if (files.has(normalizedPath)) {
      rejectArchive(`归档包含重复路径: ${normalizedPath}`)
    }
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

    // 拷贝独立切片，避免引用整个 tar 缓冲区
    files.set(normalizedPath, Uint8Array.from(tarBytes.subarray(offset, offset + effectiveSize)))
    offset += paddedSize
  }

  return files
}

/** 校验并装配内存文件集为专病包 v2 制品（目录形态与 tar.gz 归档形态共用）。 */
export function assembleDiseasePackArtifact(
  files: ReadonlyMap<string, Uint8Array>,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  for (const filePath of files.keys()) {
    const basename = filePath.split('/').at(-1) ?? filePath
    if (FORBIDDEN_PACK_OVERLAY_FILENAMES.has(basename)) {
      rejectArchive(`专病包内禁止携带医院覆盖文件（${filePath}）；医院收紧仅允许来自医院配置与注入端口`)
    }
  }

  const manifestBytes = files.get('manifest.json')
  if (manifestBytes === undefined) {
    rejectSchema('Missing manifest.json in disease pack v2 artifact')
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

  const checksumsBytes = files.get('checksums.json')
  if (checksumsBytes === undefined) {
    rejectSignature('Missing checksums.json in disease pack v2 artifact')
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
  for (const entry of checksumsParsed.data.files) {
    if (checksumsByPath.has(entry.path)) {
      rejectArchive(`文件校验清单包含重复路径: ${entry.path}`)
    }
    if (ROOT_METADATA_FILENAMES.has(entry.path)) {
      rejectArchive(`文件校验清单禁止收录根元数据文件: ${entry.path}`)
    }
    if (!entry.path.startsWith('data/') && !entry.path.startsWith('operators/')) {
      rejectArchive(`文件校验清单包含非 data/ 或 operators/ 路径: ${entry.path}`)
    }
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

  // 2. 校验 checksums.json 中的每一项 SHA-256 及算子声明中的 SHA-256
  const verifyChecksums = options?.verifyChecksums !== false
  for (const [entryPath, expectedSha256] of checksumsByPath.entries()) {
    const contentBytes = files.get(entryPath)
    if (contentBytes === undefined) {
      rejectSignature(`文件校验清单声明的文件缺失: ${entryPath}`)
    }
    if (verifyChecksums) {
      const actualSha256 = sha256HexBytes(contentBytes)
      if (actualSha256 !== expectedSha256) {
        rejectSignature(
          `文件校验和不符 (${entryPath}): expected ${expectedSha256}, actual ${actualSha256}`,
        )
      }
    }
  }

  for (const op of manifest.operators) {
    const opBytes = files.get(op.entryFile)
    if (opBytes === undefined || !checksumsByPath.has(op.entryFile)) {
      rejectSignature(`清单声明的算子文件缺失或未登记校验和: ${op.entryFile}`)
    }
    if (verifyChecksums) {
      const actualSha256 = sha256HexBytes(opBytes)
      if (actualSha256 !== op.sha256) {
        rejectSignature(
          `算子 ${op.id}@${op.version} 文件校验和不符 (${op.entryFile}): expected ${op.sha256}, actual ${actualSha256}`,
        )
      }
    }
  }

  const sortedChecksums = [...checksumsParsed.data.files].toSorted((left, right) => (
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  ))
  const contentHash = computeDiseasePackContentHash(manifest, sortedChecksums)

  // 3. 对每个 data/<section>.json 分节做严格结构校验（不做字符串级代码扫描）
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

  const pack: DiseasePack = validateAndParseDiseasePack(assembled)
  const inferredTrustLevel: DiseasePackTrustLevel = options?.trustLevel
    ?? (manifest.signingKeyId === null && signature === undefined ? 'builtin' : 'dev-unsigned')

  return {
    checksums: sortedChecksums,
    contentHash,
    files,
    manifest: pack.manifest,
    pack,
    ...(signature === undefined ? {} : { signature }),
    trustLevel: inferredTrustLevel,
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

/** 安全读取目录形态的 v2 专病包（与归档形态使用相同的校验清单、结构与安全上限）。 */
export function readDiseasePackDirectory(
  dirPath: string,
  options?: ReadDiseasePackArtifactOptions,
): LoadedDiseasePackArtifact {
  if (!existsSync(dirPath)) {
    throw new DiseasePackRuntimeError('DISEASE_PACK_DIR_NOT_FOUND', `Disease pack directory was not found: ${dirPath}`, 404)
  }
  const rootStat = statSync(dirPath)
  if (!rootStat.isDirectory()) {
    rejectArchive(`专病包路径不是目录: ${dirPath}`)
  }

  const files = new Map<string, Uint8Array>()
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
        walk(absEntry, relEntry)
        continue
      }
      if (!entryStat.isFile()) {
        rejectArchive(`专病包目录包含不支持的特殊文件: ${relEntry}`)
      }
      if (files.size + 1 > DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount) {
        rejectArchive(`专病包文件数超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount} 个）`)
      }
      if (entryStat.size > DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes) {
        rejectArchive(
          `专病包单文件 ${relEntry} 超过上限（${entryStat.size} > ${DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes} 字节）`,
        )
      }
      totalBytes += entryStat.size
      if (totalBytes > DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes) {
        rejectArchive(
          `专病包总大小超过上限（最大 ${DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes} 字节）`,
        )
      }
      files.set(relEntry, readFileSync(absEntry))
    }
  }

  walk(dirPath, '')
  return assembleDiseasePackArtifact(files, options)
}
