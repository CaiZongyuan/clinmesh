import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  artifactRemoteConfigSchema,
  clinMeshAssetManifestSchema,
  clinMeshPackManifestSchema,
  huggingFaceRemoteConfigSchema,
  httpsReleaseRemoteConfigSchema,
  isSafeSingleSegmentId,
  localRemoteConfigSchema,
  packKindSchema,
  s3RemoteConfigSchema,
  sha256HexSchema,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
  type ClinMeshPackManifest,
  type HuggingFaceRemoteConfig,
  type HttpsReleaseRemoteConfig,
  type LocalRemoteConfig,
  type PackKind,
  type PackMediaRef,
  type PackPayloadFile,
  type S3RemoteConfig,
} from '@clinmesh/contracts/data-foundation'
import type { HuggingFaceCredential, RemoteCredentialStore, S3Credential } from './secrets.ts'
import {
  S3BlobStore,
  assertSafeStorageKey,
  atomicWriteFile,
  computeFileSha256AndSize,
  computeSha256Hex,
  contentAddressedBlobKey,
  type BlobStorePort,
} from './storage.ts'

export class RemoteVisibilityViolationError extends Error {
  readonly code = 'REMOTE_VISIBILITY_VIOLATION' as const
  readonly assetId: string
  readonly remoteId: string
  readonly reasons: readonly string[]

  constructor(assetId: string, remoteId: string, reasons: readonly string[]) {
    super(
      `REMOTE_VISIBILITY_VIOLATION: refusing to push asset "${assetId}" to non-private remote "${remoteId}": ${reasons.join('; ')}`,
    )
    this.name = 'RemoteVisibilityViolationError'
    this.assetId = assetId
    this.remoteId = remoteId
    this.reasons = reasons
  }
}

export function assertRemoteVisibilityAllowed(
  manifestInput: ClinMeshAssetManifest,
  remoteInput: ArtifactRemoteConfig,
): void {
  const manifest = clinMeshAssetManifestSchema.parse(manifestInput)
  const remote = artifactRemoteConfigSchema.parse(remoteInput)

  const reasons: string[] = []
  if (manifest.origin === 'deidentified-real') {
    reasons.push('asset origin is "deidentified-real" and requires a private remote')
  }
  if (manifest.classification === 'controlled-deidentified') {
    reasons.push('asset classification is "controlled-deidentified" and requires a private remote')
  }
  if (!manifest.license.redistribution) {
    reasons.push(`asset license "${manifest.license.id}" forbids redistribution (redistribution: false)`)
  }

  // Fail closed: any restricted asset is blocked unless the validated remote is explicitly private.
  if (reasons.length > 0 && remote.visibility !== 'private') {
    throw new RemoteVisibilityViolationError(manifest.id, remote.id, reasons)
  }
}

export const packChecksumsSchema = z.object({
  schemaVersion: z.literal('clinmesh.pack-checksums.v1'),
  packId: z.string().min(1).max(256),
  version: z.string().min(1).max(128),
  manifestSha256: sha256HexSchema,
  files: z.record(z.string(), sha256HexSchema),
}).strict()

export type PackChecksums = z.infer<typeof packChecksumsSchema>

export interface PackMediaInput {
  readonly mediaId: string
  readonly sourcePath?: string
  readonly bytes?: Uint8Array
  readonly sha256?: string
  readonly byteLength?: number
  readonly modality: string
  readonly relativeUri?: string
}

export interface PackDirectoryInput {
  readonly sourceDir: string
  readonly outputDir: string
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly assetManifest: ClinMeshAssetManifest
  readonly media?: readonly PackMediaInput[]
  readonly mediaBlobStore?: BlobStorePort
  readonly createdAt?: string
}

export interface PackBundleResult {
  readonly bundleDir: string
  readonly manifest: ClinMeshPackManifest
  readonly checksums: PackChecksums
  readonly manifestSha256: string
}

export interface VerifiedBundleResult {
  readonly bundleDir: string
  readonly manifest: ClinMeshPackManifest
  readonly checksums: PackChecksums
  readonly manifestSha256: string
  readonly verifiedFileCount: number
}

export interface UnpackBundleResult {
  readonly manifest: ClinMeshPackManifest
  readonly targetDir: string
  readonly verifiedFileCount: number
  readonly mediaRefs: readonly PackMediaRef[]
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.json': 'application/json',
  '.ndjson': 'application/x-ndjson',
  '.jsonl': 'application/x-ndjson',
  '.parquet': 'application/vnd.apache.parquet',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.sqlite': 'application/vnd.sqlite3',
  '.db': 'application/vnd.sqlite3',
  '.dcm': 'application/dicom',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

function inferMediaType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MEDIA_TYPES[ext] ?? 'application/octet-stream'
}

function resolveContainedPath(rootDir: string, safeRelPosix: string): string {
  const safeKey = assertSafeStorageKey(safeRelPosix)
  const absRoot = resolve(rootDir)
  const target = resolve(absRoot, ...safeKey.split('/'))
  const rel = relative(absRoot, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: path "${safeRelPosix}" escapes "${absRoot}"`)
  }
  return target
}

async function collectRelativeFiles(rootDir: string): Promise<string[]> {
  const absRoot = resolve(rootDir)
  const collected: string[] = []

  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`PACK_SYMLINK_FORBIDDEN: symlinks are not allowed in pack sources ("${fullPath}")`)
      }
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        const rel = relative(absRoot, fullPath).split(sep).join('/')
        collected.push(assertSafeStorageKey(rel))
      }
    }
  }

  await walk(absRoot)
  collected.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return collected
}

async function cancelBodyQuietly(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel()
  } catch {
    // Ignore cancel errors on already-closed streams
  }
}

export async function packDirectoryToBundle(input: PackDirectoryInput): Promise<PackBundleResult> {
  const assetManifest = clinMeshAssetManifestSchema.parse(input.assetManifest)
  if (input.packId !== assetManifest.id) {
    throw new Error(
      `PACK_IDENTITY_MISMATCH: packId "${input.packId}" must match assetManifest.id "${assetManifest.id}"`,
    )
  }
  if (input.version !== assetManifest.version) {
    throw new Error(
      `PACK_IDENTITY_MISMATCH: version "${input.version}" must match assetManifest.version "${assetManifest.version}"`,
    )
  }
  if (input.packKind !== assetManifest.packKind) {
    throw new Error(
      `PACK_KIND_MISMATCH: packKind "${input.packKind}" does not match assetManifest.packKind "${assetManifest.packKind}"`,
    )
  }
  const sourceDir = resolve(input.sourceDir)
  const outputDir = resolve(input.outputDir)
  const payloadDir = resolve(outputDir, 'payload')
  await mkdir(payloadDir, { recursive: true })

  const relFiles = await collectRelativeFiles(sourceDir)
  const payloadFiles: PackPayloadFile[] = []
  const checksumMap: Record<string, string> = {}

  for (const relPath of relFiles) {
    const srcPath = resolveContainedPath(sourceDir, relPath)
    const bytes = await readFile(srcPath)
    const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const sha256 = computeSha256Hex(data)
    const destPath = resolveContainedPath(payloadDir, relPath)
    await atomicWriteFile(destPath, data)

    payloadFiles.push({
      path: relPath,
      sha256,
      byteLength: data.byteLength,
      mediaType: inferMediaType(relPath),
    })
    checksumMap[`payload/${relPath}`] = sha256
  }

  const mediaRefs: PackMediaRef[] = []
  const seenMediaIds = new Map<string, string>()
  const storedMediaHashes = new Set<string>()

  for (const item of input.media ?? []) {
    let sha256: string
    let byteLength: number
    let mediaBytes: Uint8Array | undefined

    if (item.bytes !== undefined) {
      mediaBytes = item.bytes
      sha256 = computeSha256Hex(mediaBytes)
      byteLength = mediaBytes.byteLength
      if (item.sha256 !== undefined && item.sha256.toLowerCase() !== sha256) {
        throw new Error(`MEDIA_SHA256_MISMATCH: media "${item.mediaId}" sha256 does not match provided bytes`)
      }
    } else if (item.sourcePath !== undefined) {
      const fileBuf = await readFile(resolve(item.sourcePath))
      mediaBytes = new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength)
      sha256 = computeSha256Hex(mediaBytes)
      byteLength = mediaBytes.byteLength
      if (item.sha256 !== undefined && item.sha256.toLowerCase() !== sha256) {
        throw new Error(`MEDIA_SHA256_MISMATCH: media "${item.mediaId}" sha256 does not match source file`)
      }
    } else if (item.sha256 !== undefined && item.byteLength !== undefined) {
      sha256 = sha256HexSchema.parse(item.sha256.toLowerCase())
      byteLength = item.byteLength
    } else {
      throw new Error(`INVALID_MEDIA_REF: media "${item.mediaId}" must specify bytes, sourcePath, or sha256+byteLength`)
    }

    const existingSha = seenMediaIds.get(item.mediaId)
    if (existingSha !== undefined) {
      if (existingSha !== sha256) {
        throw new Error(`DUPLICATE_MEDIA_ID_CONFLICT: mediaId "${item.mediaId}" mapped to two different digests`)
      }
      continue
    }
    seenMediaIds.set(item.mediaId, sha256)

    // Deduplicate raw media blobs into the content-addressed blob store instead of duplicating into pack payload.
    if (input.mediaBlobStore !== undefined && mediaBytes !== undefined && !storedMediaHashes.has(sha256)) {
      const blobKey = contentAddressedBlobKey(sha256)
      const alreadyValid = await input.mediaBlobStore.verifySha256(blobKey, sha256)
      if (!alreadyValid) {
        await input.mediaBlobStore.put(blobKey, mediaBytes, { expectedSha256: sha256 })
      }
      storedMediaHashes.add(sha256)
    }

    mediaRefs.push({
      mediaId: item.mediaId,
      sha256,
      byteLength,
      modality: item.modality,
      ...(item.relativeUri !== undefined ? { relativeUri: assertSafeStorageKey(item.relativeUri) } : {}),
    })
  }

  mediaRefs.sort((a, b) => (a.mediaId < b.mediaId ? -1 : a.mediaId > b.mediaId ? 1 : 0))

  const manifest: ClinMeshPackManifest = clinMeshPackManifestSchema.parse({
    schemaVersion: 'clinmesh.pack.v1',
    packId: input.packId,
    version: input.version,
    packKind: input.packKind,
    assetManifest,
    payloadFiles,
    mediaRefs,
    createdAt: input.createdAt ?? new Date().toISOString(),
  })

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
  const manifestSha256 = computeSha256Hex(manifestJson)

  const sortedChecksumFiles: Record<string, string> = {}
  for (const key of Object.keys(checksumMap).toSorted()) {
    sortedChecksumFiles[key] = checksumMap[key]!
  }

  const checksums: PackChecksums = packChecksumsSchema.parse({
    schemaVersion: 'clinmesh.pack-checksums.v1',
    packId: manifest.packId,
    version: manifest.version,
    manifestSha256,
    files: sortedChecksumFiles,
  })

  await atomicWriteFile(resolve(outputDir, 'manifest.json'), manifestJson)
  await atomicWriteFile(resolve(outputDir, 'checksums.json'), `${JSON.stringify(checksums, null, 2)}\n`)

  return {
    bundleDir: outputDir,
    manifest,
    checksums,
    manifestSha256,
  }
}

export async function verifyBundleDirectory(bundleDirInput: string): Promise<VerifiedBundleResult> {
  const bundleDir = resolve(bundleDirInput)
  const manifestPath = resolve(bundleDir, 'manifest.json')
  const checksumsPath = resolve(bundleDir, 'checksums.json')

  const rawManifestBytes = await readFile(manifestPath)
  const actualManifestSha256 = computeSha256Hex(
    new Uint8Array(rawManifestBytes.buffer, rawManifestBytes.byteOffset, rawManifestBytes.byteLength),
  )
  const manifest = clinMeshPackManifestSchema.parse(JSON.parse(rawManifestBytes.toString('utf8')))

  const rawChecksumsText = await readFile(checksumsPath, 'utf8')
  const checksums = packChecksumsSchema.parse(JSON.parse(rawChecksumsText))

  if (checksums.packId !== manifest.packId || checksums.version !== manifest.version) {
    throw new Error(
      `PACK_TAMPER_DETECTED: checksums identity (${checksums.packId}@${checksums.version}) does not match manifest (${manifest.packId}@${manifest.version})`,
    )
  }

  if (checksums.manifestSha256 !== actualManifestSha256) {
    throw new Error(
      `PACK_TAMPER_DETECTED: manifest.json sha256 mismatch (expected ${checksums.manifestSha256}, actual ${actualManifestSha256})`,
    )
  }

  const payloadDir = resolve(bundleDir, 'payload')
  const expectedChecksumKeys = new Set<string>()

  for (const entry of manifest.payloadFiles) {
    const safePath = assertSafeStorageKey(entry.path)
    const checksumKey = `payload/${safePath}`
    expectedChecksumKeys.add(checksumKey)

    const listedChecksum = checksums.files[checksumKey]
    if (listedChecksum === undefined || listedChecksum !== entry.sha256) {
      throw new Error(
        `PACK_TAMPER_DETECTED: checksums.json mismatch for "${checksumKey}"`,
      )
    }

    const fileAbs = resolveContainedPath(payloadDir, safePath)
    let actual: { readonly sha256: string; readonly byteLength: number }
    try {
      actual = await computeFileSha256AndSize(fileAbs)
    } catch {
      throw new Error(`PACK_TAMPER_DETECTED: missing payload file "${safePath}"`)
    }

    if (actual.sha256 !== entry.sha256 || actual.byteLength !== entry.byteLength) {
      throw new Error(
        `PACK_TAMPER_DETECTED: integrity mismatch for "${safePath}" (expected ${entry.sha256}/${entry.byteLength}B, actual ${actual.sha256}/${actual.byteLength}B)`,
      )
    }
  }

  for (const key of Object.keys(checksums.files)) {
    if (!expectedChecksumKeys.has(key)) {
      throw new Error(`PACK_TAMPER_DETECTED: unexpected checksum entry "${key}" not declared in manifest`)
    }
  }

  if (existsSync(payloadDir)) {
    const actualFiles = await collectRelativeFiles(payloadDir)
    for (const rel of actualFiles) {
      if (!expectedChecksumKeys.has(`payload/${rel}`)) {
        throw new Error(`PACK_TAMPER_DETECTED: unexpected unmanifested payload file "${rel}"`)
      }
    }
  } else if (manifest.payloadFiles.length > 0) {
    throw new Error('PACK_TAMPER_DETECTED: payload directory missing while manifest declares payload files')
  }

  return {
    bundleDir,
    manifest,
    checksums,
    manifestSha256: actualManifestSha256,
    verifiedFileCount: manifest.payloadFiles.length,
  }
}

export async function unpackAndVerifyBundle(
  bundleDirInput: string,
  targetDirInput: string,
): Promise<UnpackBundleResult> {
  const verified = await verifyBundleDirectory(bundleDirInput)
  const payloadDir = resolve(verified.bundleDir, 'payload')
  const targetDir = resolve(targetDirInput)
  await mkdir(targetDir, { recursive: true })

  for (const entry of verified.manifest.payloadFiles) {
    const srcPath = resolveContainedPath(payloadDir, entry.path)
    const destPath = resolveContainedPath(targetDir, entry.path)
    const buf = await readFile(srcPath)
    const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    await atomicWriteFile(destPath, data)
  }

  return {
    manifest: verified.manifest,
    targetDir,
    verifiedFileCount: verified.verifiedFileCount,
    mediaRefs: verified.manifest.mediaRefs,
  }
}

export interface RemotePackSummary {
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly manifestSha256?: string
  readonly createdAt?: string
}

export interface PushPackOptions {
  readonly mediaBlobStore?: BlobStorePort
}

export interface PullPackOptions {
  readonly mediaBlobStore?: BlobStorePort
  readonly downloadMedia?: boolean
}

export interface ArtifactDistributionPort {
  readonly remote: ArtifactRemoteConfig
  pushPack(bundleDir: string, options?: PushPackOptions): Promise<ClinMeshPackManifest>
  pullPack(
    packId: string,
    version: string,
    targetBundleDir: string,
    options?: PullPackOptions,
  ): Promise<ClinMeshPackManifest>
  listPacks(): Promise<RemotePackSummary[]>
}

function assertSinglePackSegment(value: string, label: string): string {
  if (!isSafeSingleSegmentId(value)) {
    throw new Error(`INVALID_PACK_SEGMENT: ${label} "${value}" must be a single path-safe segment`)
  }
  return value
}

function packRemotePrefix(packId: string, version: string): string {
  return `packs/${assertSinglePackSegment(packId, 'packId')}/${assertSinglePackSegment(version, 'version')}`
}

function mediaRemoteKey(sha256: string): string {
  return `media/${contentAddressedBlobKey(sha256)}`
}

export function isTopLevelPackManifestKey(relKey: string, optionalPrefix = ''): boolean {
  const normalizedPrefix = optionalPrefix.replace(/^\/+|\/+$/g, '')
  let candidate = relKey.replace(/^\/+/, '')
  if (normalizedPrefix.length > 0) {
    if (!candidate.startsWith(`${normalizedPrefix}/`)) return false
    candidate = candidate.slice(normalizedPrefix.length + 1)
  }
  const parts = candidate.split('/')
  if (parts.length !== 4) return false
  return (
    parts[0] === 'packs'
    && isSafeSingleSegmentId(parts[1]!)
    && isSafeSingleSegmentId(parts[2]!)
    && parts[3] === 'manifest.json'
  )
}

function sortPackSummaries(items: RemotePackSummary[]): RemotePackSummary[] {
  return [...items].sort((a, b) => {
    if (a.packId !== b.packId) return a.packId < b.packId ? -1 : 1
    return a.version < b.version ? -1 : a.version > b.version ? 1 : 0
  })
}

async function readRequiredLocalMediaBlob(
  ref: PackMediaRef,
  mediaBlobStore: BlobStorePort | undefined,
  remoteId: string,
): Promise<Uint8Array> {
  if (mediaBlobStore === undefined) {
    throw new Error(
      `MISSING_MEDIA_BLOB: pack references media "${ref.mediaId}" (${ref.sha256}) which is absent on remote "${remoteId}" and no mediaBlobStore was provided`,
    )
  }
  const blobKey = contentAddressedBlobKey(ref.sha256)
  const meta = await mediaBlobStore.head(blobKey)
  if (meta === undefined) {
    throw new Error(
      `MISSING_MEDIA_BLOB: media "${ref.mediaId}" (${ref.sha256}) not found in local mediaBlobStore or remote "${remoteId}"`,
    )
  }
  const bytes = await mediaBlobStore.get(blobKey)
  if (computeSha256Hex(bytes) !== ref.sha256) {
    throw new Error(`MEDIA_SHA256_MISMATCH: local media blob "${ref.mediaId}" failed digest check`)
  }
  return bytes
}

async function ensureVerifiedLocalMediaBlobs(
  mediaRefs: readonly PackMediaRef[],
  mediaBlobStore: BlobStorePort,
  fetchRemoteMediaBytes: (ref: PackMediaRef) => Promise<Uint8Array>,
): Promise<void> {
  const verifiedHashes = new Set<string>()
  for (const ref of mediaRefs) {
    const expectedSha = ref.sha256.toLowerCase()
    if (verifiedHashes.has(expectedSha)) continue
    const localBlobKey = contentAddressedBlobKey(expectedSha)
    const alreadyValid = await mediaBlobStore.verifySha256(localBlobKey, expectedSha)
    if (!alreadyValid) {
      const mediaBytes = await fetchRemoteMediaBytes(ref)
      await mediaBlobStore.put(localBlobKey, mediaBytes, { expectedSha256: expectedSha })
    }
    verifiedHashes.add(expectedSha)
  }
}

function assertPulledPackIdentity(
  manifest: ClinMeshPackManifest,
  expectedPackId: string,
  expectedVersion: string,
): void {
  if (manifest.packId !== expectedPackId || manifest.version !== expectedVersion) {
    throw new Error(
      `PACK_IDENTITY_MISMATCH: requested ${expectedPackId}@${expectedVersion} but pulled manifest declares ${manifest.packId}@${manifest.version}`,
    )
  }
}

// ── 1. Local Remote Adapter ───────────────────────────────────────────────────

export class LocalRemoteAdapter implements ArtifactDistributionPort {
  readonly remote: LocalRemoteConfig

  constructor(remote: LocalRemoteConfig) {
    this.remote = localRemoteConfigSchema.parse(remote)
  }

  async pushPack(bundleDir: string, options?: PushPackOptions): Promise<ClinMeshPackManifest> {
    const verified = await verifyBundleDirectory(bundleDir)
    assertRemoteVisibilityAllowed(verified.manifest.assetManifest, this.remote)

    const rootDir = resolve(this.remote.rootDir)
    const remotePackDir = resolveContainedPath(rootDir, packRemotePrefix(verified.manifest.packId, verified.manifest.version))
    const remotePayloadDir = resolve(remotePackDir, 'payload')
    await mkdir(remotePayloadDir, { recursive: true })

    // Fail closed if any referenced media blob is missing both remotely and locally.
    const checkedHashes = new Set<string>()
    for (const ref of verified.manifest.mediaRefs) {
      if (checkedHashes.has(ref.sha256)) continue
      const destMediaPath = resolveContainedPath(rootDir, mediaRemoteKey(ref.sha256))
      if (existsSync(destMediaPath)) {
        const remoteDigest = await computeFileSha256AndSize(destMediaPath)
        if (remoteDigest.sha256 !== ref.sha256) {
          throw new Error(`MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" failed digest check`)
        }
      } else {
        const bytes = await readRequiredLocalMediaBlob(ref, options?.mediaBlobStore, this.remote.id)
        await atomicWriteFile(destMediaPath, bytes)
      }
      checkedHashes.add(ref.sha256)
    }

    for (const file of verified.manifest.payloadFiles) {
      const src = resolveContainedPath(resolve(verified.bundleDir, 'payload'), file.path)
      const dest = resolveContainedPath(remotePayloadDir, file.path)
      const data = await readFile(src)
      await atomicWriteFile(dest, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    }

    const checksumsRaw = await readFile(resolve(verified.bundleDir, 'checksums.json'))
    const manifestRaw = await readFile(resolve(verified.bundleDir, 'manifest.json'))
    await atomicWriteFile(
      resolve(remotePackDir, 'checksums.json'),
      new Uint8Array(checksumsRaw.buffer, checksumsRaw.byteOffset, checksumsRaw.byteLength),
    )
    await atomicWriteFile(
      resolve(remotePackDir, 'manifest.json'),
      new Uint8Array(manifestRaw.buffer, manifestRaw.byteOffset, manifestRaw.byteLength),
    )

    return verified.manifest
  }

  async pullPack(
    packId: string,
    version: string,
    targetBundleDir: string,
    options?: PullPackOptions,
  ): Promise<ClinMeshPackManifest> {
    const rootDir = resolve(this.remote.rootDir)
    const remotePackDir = resolveContainedPath(rootDir, packRemotePrefix(packId, version))
    const verifiedRemote = await verifyBundleDirectory(remotePackDir)
    assertPulledPackIdentity(verifiedRemote.manifest, packId, version)

    const targetDir = resolve(targetBundleDir)
    const targetPayloadDir = resolve(targetDir, 'payload')
    await mkdir(targetPayloadDir, { recursive: true })

    for (const file of verifiedRemote.manifest.payloadFiles) {
      const src = resolveContainedPath(resolve(remotePackDir, 'payload'), file.path)
      const dest = resolveContainedPath(targetPayloadDir, file.path)
      const data = await readFile(src)
      await atomicWriteFile(dest, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    }

    const checksumsRaw = await readFile(resolve(remotePackDir, 'checksums.json'))
    const manifestRaw = await readFile(resolve(remotePackDir, 'manifest.json'))
    await atomicWriteFile(
      resolve(targetDir, 'checksums.json'),
      new Uint8Array(checksumsRaw.buffer, checksumsRaw.byteOffset, checksumsRaw.byteLength),
    )
    await atomicWriteFile(
      resolve(targetDir, 'manifest.json'),
      new Uint8Array(manifestRaw.buffer, manifestRaw.byteOffset, manifestRaw.byteLength),
    )

    const verifiedLocal = await verifyBundleDirectory(targetDir)

    if (options?.downloadMedia === true && options.mediaBlobStore !== undefined) {
      await ensureVerifiedLocalMediaBlobs(
        verifiedLocal.manifest.mediaRefs,
        options.mediaBlobStore,
        async (ref) => {
          const remoteMediaPath = resolveContainedPath(rootDir, mediaRemoteKey(ref.sha256))
          if (!existsSync(remoteMediaPath)) {
            throw new Error(`REMOTE_MEDIA_MISSING: media blob ${ref.sha256} (${ref.mediaId}) not found on local remote`)
          }
          const buf = await readFile(remoteMediaPath)
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        },
      )
    }

    return verifiedLocal.manifest
  }

  async listPacks(): Promise<RemotePackSummary[]> {
    const rootDir = resolve(this.remote.rootDir)
    const packsDir = resolve(rootDir, 'packs')
    if (!existsSync(packsDir)) return []

    const results: RemotePackSummary[] = []
    const packDirs = await readdir(packsDir, { withFileTypes: true })
    for (const packDir of packDirs) {
      if (!packDir.isDirectory() || !isSafeSingleSegmentId(packDir.name)) continue
      const packAbs = resolve(packsDir, packDir.name)
      const versionDirs = await readdir(packAbs, { withFileTypes: true })
      for (const versionDir of versionDirs) {
        if (!versionDir.isDirectory() || !isSafeSingleSegmentId(versionDir.name)) continue
        const manifestPath = resolve(packAbs, versionDir.name, 'manifest.json')
        if (!existsSync(manifestPath)) continue
        const relKey = relative(rootDir, manifestPath).split(sep).join('/')
        if (!isTopLevelPackManifestKey(relKey)) continue
        const info = await stat(manifestPath)
        if (!info.isFile()) continue
        const raw = await readFile(manifestPath)
        const manifest = clinMeshPackManifestSchema.parse(JSON.parse(raw.toString('utf8')))
        results.push({
          packId: manifest.packId,
          version: manifest.version,
          packKind: manifest.packKind,
          manifestSha256: computeSha256Hex(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)),
          createdAt: manifest.createdAt,
        })
      }
    }

    return sortPackSummaries(results)
  }
}

// ── 2. S3 Remote Adapter ──────────────────────────────────────────────────────

export interface S3RemoteAdapterOptions {
  readonly remote: S3RemoteConfig
  readonly credentials?: S3Credential
  readonly blobStore?: S3BlobStore
  readonly fetchImpl?: typeof fetch
}

export class S3RemoteAdapter implements ArtifactDistributionPort {
  readonly remote: S3RemoteConfig
  readonly #store: S3BlobStore

  constructor(options: S3RemoteAdapterOptions) {
    this.remote = s3RemoteConfigSchema.parse(options.remote)
    if (options.blobStore !== undefined) {
      this.#store = options.blobStore
    } else {
      if (options.credentials === undefined) {
        throw new Error(`MISSING_REMOTE_CREDENTIALS: S3 remote "${this.remote.id}" requires credentials`)
      }
      this.#store = new S3BlobStore({
        endpoint: this.remote.endpoint,
        bucket: this.remote.bucket,
        region: this.remote.region,
        ...(this.remote.prefix !== undefined ? { prefix: this.remote.prefix } : {}),
        ...(this.remote.forcePathStyle !== undefined ? { forcePathStyle: this.remote.forcePathStyle } : {}),
        credentials: options.credentials,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
    }
  }

  async pushPack(bundleDir: string, options?: PushPackOptions): Promise<ClinMeshPackManifest> {
    const verified = await verifyBundleDirectory(bundleDir)
    assertRemoteVisibilityAllowed(verified.manifest.assetManifest, this.remote)

    const baseKey = packRemotePrefix(verified.manifest.packId, verified.manifest.version)

    // Fail closed if any referenced media blob is missing both remotely and locally,
    // and verify any pre-existing remote object before reusing it.
    const checkedHashes = new Set<string>()
    for (const ref of verified.manifest.mediaRefs) {
      if (checkedHashes.has(ref.sha256)) continue
      const remoteKey = mediaRemoteKey(ref.sha256)
      const existing = await this.#store.head(remoteKey)
      if (existing === undefined) {
        const bytes = await readRequiredLocalMediaBlob(ref, options?.mediaBlobStore, this.remote.id)
        await this.#store.put(remoteKey, bytes, {
          contentType: 'application/octet-stream',
          expectedSha256: ref.sha256,
        })
      } else {
        const expectedSha = ref.sha256.toLowerCase()
        if (existing.byteLength !== ref.byteLength) {
          throw new Error(
            `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on S3 remote "${this.remote.id}" has unexpected byte length (${existing.byteLength} !== ${ref.byteLength})`,
          )
        }
        if (existing.sha256 !== undefined) {
          if (existing.sha256.toLowerCase() !== expectedSha) {
            throw new Error(
              `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on S3 remote "${this.remote.id}" has mismatched digest metadata`,
            )
          }
        } else {
          const verifiedRemote = await this.#store.verifySha256(remoteKey, expectedSha)
          if (!verifiedRemote) {
            throw new Error(
              `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on S3 remote "${this.remote.id}" failed digest check`,
            )
          }
        }
      }
      checkedHashes.add(ref.sha256)
    }

    for (const file of verified.manifest.payloadFiles) {
      const srcPath = resolveContainedPath(resolve(verified.bundleDir, 'payload'), file.path)
      const buf = await readFile(srcPath)
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      await this.#store.put(`${baseKey}/payload/${file.path}`, bytes, {
        contentType: file.mediaType,
        expectedSha256: file.sha256,
      })
    }

    const checksumsBuf = await readFile(resolve(verified.bundleDir, 'checksums.json'))
    await this.#store.put(
      `${baseKey}/checksums.json`,
      new Uint8Array(checksumsBuf.buffer, checksumsBuf.byteOffset, checksumsBuf.byteLength),
      { contentType: 'application/json' },
    )

    const manifestBuf = await readFile(resolve(verified.bundleDir, 'manifest.json'))
    await this.#store.put(
      `${baseKey}/manifest.json`,
      new Uint8Array(manifestBuf.buffer, manifestBuf.byteOffset, manifestBuf.byteLength),
      { contentType: 'application/json', expectedSha256: verified.manifestSha256 },
    )

    return verified.manifest
  }

  async pullPack(
    packId: string,
    version: string,
    targetBundleDir: string,
    options?: PullPackOptions,
  ): Promise<ClinMeshPackManifest> {
    const baseKey = packRemotePrefix(packId, version)
    const targetDir = resolve(targetBundleDir)
    const targetPayloadDir = resolve(targetDir, 'payload')
    await mkdir(targetPayloadDir, { recursive: true })

    const manifestBytes = await this.#store.get(`${baseKey}/manifest.json`)
    const manifest = clinMeshPackManifestSchema.parse(JSON.parse(Buffer.from(manifestBytes).toString('utf8')))
    assertPulledPackIdentity(manifest, packId, version)
    const checksumsBytes = await this.#store.get(`${baseKey}/checksums.json`)

    await atomicWriteFile(resolve(targetDir, 'manifest.json'), manifestBytes)
    await atomicWriteFile(resolve(targetDir, 'checksums.json'), checksumsBytes)

    for (const file of manifest.payloadFiles) {
      const payloadBytes = await this.#store.get(`${baseKey}/payload/${file.path}`)
      const destPath = resolveContainedPath(targetPayloadDir, file.path)
      await atomicWriteFile(destPath, payloadBytes)
    }

    const verified = await verifyBundleDirectory(targetDir)

    if (options?.downloadMedia === true && options.mediaBlobStore !== undefined) {
      await ensureVerifiedLocalMediaBlobs(
        verified.manifest.mediaRefs,
        options.mediaBlobStore,
        ref => this.#store.get(mediaRemoteKey(ref.sha256)),
      )
    }

    return verified.manifest
  }

  async listPacks(): Promise<RemotePackSummary[]> {
    const entries = await this.#store.list('packs/')
    const manifestEntries = entries.filter(entry => isTopLevelPackManifestKey(entry.key))
    const summaries: RemotePackSummary[] = []

    for (const entry of manifestEntries) {
      const bytes = await this.#store.get(entry.key)
      const manifest = clinMeshPackManifestSchema.parse(JSON.parse(Buffer.from(bytes).toString('utf8')))
      summaries.push({
        packId: manifest.packId,
        version: manifest.version,
        packKind: manifest.packKind,
        manifestSha256: computeSha256Hex(bytes),
        createdAt: manifest.createdAt,
      })
    }

    return sortPackSummaries(summaries)
  }
}

// ── 3. Hugging Face Hub Remote Adapter ────────────────────────────────────────

const hfRepoInfoSchema = z.object({
  id: z.string().optional(),
  private: z.boolean(),
}).passthrough()

const hfPreuploadResponseSchema = z.object({
  files: z.array(z.object({
    path: z.string(),
    uploadMode: z.enum(['regular', 'lfs']),
    shouldIgnore: z.boolean().optional(),
  }).passthrough()),
}).passthrough()

const hfLfsBatchResponseSchema = z.object({
  objects: z.array(z.object({
    oid: z.string(),
    size: z.number(),
    authenticated: z.boolean().optional(),
    error: z.object({
      code: z.number().int(),
      message: z.string(),
    }).passthrough().optional(),
    actions: z.object({
      upload: z.object({
        href: z.string(),
        header: z.record(z.string(), z.string()).optional(),
      }).passthrough().optional(),
      verify: z.object({
        href: z.string(),
        header: z.record(z.string(), z.string()).optional(),
      }).passthrough().optional(),
    }).passthrough().optional(),
  }).passthrough()),
}).passthrough()

const hfTreeEntrySchema = z.array(z.object({
  type: z.string(),
  path: z.string(),
}).passthrough())

export interface HuggingFaceRemoteAdapterOptions {
  readonly remote: HuggingFaceRemoteConfig
  readonly credentials?: HuggingFaceCredential
  readonly fetchImpl?: typeof fetch
  readonly lfsThresholdBytes?: number
}

function hfRepoPlural(repoType: HuggingFaceRemoteConfig['repoType']): string {
  if (repoType === 'model') return 'models'
  if (repoType === 'space') return 'spaces'
  return 'datasets'
}

function hfResolvePrefix(repoType: HuggingFaceRemoteConfig['repoType']): string {
  if (repoType === 'model') return ''
  if (repoType === 'space') return 'spaces/'
  return 'datasets/'
}

function assertHttpOrHttpsUrl(rawUrl: string, contextLabel: string): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`HF_LFS_INVALID_UPLOAD_URL: ${contextLabel} is not a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `HF_LFS_INVALID_UPLOAD_URL: ${contextLabel} protocol "${parsed.protocol}" is forbidden (expected http: or https:)`,
    )
  }
}

export class HuggingFaceRemoteAdapter implements ArtifactDistributionPort {
  readonly remote: HuggingFaceRemoteConfig
  readonly #endpoint: string
  readonly #credentials: HuggingFaceCredential | undefined
  readonly #fetchImpl: typeof fetch
  readonly #pathPrefix: string
  readonly #lfsThresholdBytes: number

  constructor(options: HuggingFaceRemoteAdapterOptions) {
    this.remote = huggingFaceRemoteConfigSchema.parse(options.remote)
    this.#endpoint = (this.remote.hubBaseUrl ?? this.remote.endpoint ?? 'https://huggingface.co').replace(/\/+$/, '')
    this.#credentials = options.credentials
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
    const pathPrefix = this.remote.pathPrefix ?? ''
    if (pathPrefix.length > 0) {
      assertSafeStorageKey(pathPrefix)
    }
    this.#pathPrefix = pathPrefix
    this.#lfsThresholdBytes = options.lfsThresholdBytes ?? 1024 * 1024
  }

  #authHeaders(extra?: Readonly<Record<string, string>>): Record<string, string> {
    const headers: Record<string, string> = { ...extra }
    if (this.#credentials !== undefined) {
      headers.authorization = `Bearer ${this.#credentials.token}`
    }
    return headers
  }

  #repoPath(relPath: string): string {
    const safe = assertSafeStorageKey(relPath)
    return this.#pathPrefix.length > 0 ? `${this.#pathPrefix}/${safe}` : safe
  }

  #resolveUrl(repoRelativePath: string): string {
    const encodedPath = repoRelativePath.split('/').map(encodeURIComponent).join('/')
    const prefix = hfResolvePrefix(this.remote.repoType)
    return `${this.#endpoint}/${prefix}${this.remote.repoId}/resolve/${encodeURIComponent(this.remote.branch)}/${encodedPath}`
  }

  async #verifyExistingRemoteMedia(repoRelPath: string, ref: PackMediaRef): Promise<boolean> {
    const resp = await this.#fetchImpl(this.#resolveUrl(repoRelPath), {
      method: 'HEAD',
      headers: this.#authHeaders(),
    })
    await cancelBodyQuietly(resp)
    if (resp.status === 404) return false
    if (!resp.ok) {
      throw new Error(`HF_MEDIA_HEAD_FAILED: HEAD "${repoRelPath}" returned ${resp.status}`)
    }
    const expectedSha = ref.sha256.toLowerCase()
    const rawSize = resp.headers.get('x-linked-size') ?? resp.headers.get('content-length')
    if (rawSize !== null) {
      const parsedSize = Number(rawSize)
      if (Number.isFinite(parsedSize) && parsedSize !== ref.byteLength) {
        throw new Error(
          `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on Hugging Face remote "${this.remote.id}" has unexpected byte length (${parsedSize} !== ${ref.byteLength})`,
        )
      }
    }
    const rawLinkedEtag = resp.headers.get('x-linked-etag')?.trim().replace(/^"+|"+$/g, '').toLowerCase()
    if (rawLinkedEtag !== undefined && sha256HexSchema.safeParse(rawLinkedEtag).success) {
      if (rawLinkedEtag !== expectedSha) {
        throw new Error(
          `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on Hugging Face remote "${this.remote.id}" has mismatched digest metadata`,
        )
      }
      return true
    }
    const remoteBytes = await this.#downloadFile(repoRelPath)
    if (remoteBytes.byteLength !== ref.byteLength || computeSha256Hex(remoteBytes) !== expectedSha) {
      throw new Error(
        `MEDIA_SHA256_MISMATCH: existing remote media blob "${ref.mediaId}" on Hugging Face remote "${this.remote.id}" failed digest check`,
      )
    }
    return true
  }

  async verifyRepoVisibility(): Promise<{ readonly private: boolean }> {
    const plural = hfRepoPlural(this.remote.repoType)
    const url = `${this.#endpoint}/api/${plural}/${this.remote.repoId}`
    const resp = await this.#fetchImpl(url, {
      method: 'GET',
      headers: this.#authHeaders({ accept: 'application/json' }),
    })
    if (!resp.ok) {
      await cancelBodyQuietly(resp)
      throw new Error(`HF_REPO_INSPECT_FAILED: failed to inspect repo "${this.remote.repoId}" (${resp.status})`)
    }
    let rawJson: unknown
    try {
      rawJson = await resp.json()
    } catch {
      throw new Error(`HF_REPO_INSPECT_INVALID: non-JSON visibility response for repo "${this.remote.repoId}"`)
    }
    const parsed = hfRepoInfoSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new Error(`HF_REPO_INSPECT_INVALID: missing or invalid boolean "private" field for repo "${this.remote.repoId}"`)
    }
    return { private: parsed.data.private }
  }

  async pushPack(bundleDir: string, options?: PushPackOptions): Promise<ClinMeshPackManifest> {
    const verified = await verifyBundleDirectory(bundleDir)
    // 1. Static visibility check on configured remote.
    assertRemoteVisibilityAllowed(verified.manifest.assetManifest, this.remote)

    // 2. Live Hugging Face Hub visibility check prevents pushing restricted assets to a public repo
    //    even if local remote configuration mistakenly claims visibility: "private".
    const liveRepo = await this.verifyRepoVisibility()
    assertRemoteVisibilityAllowed(verified.manifest.assetManifest, {
      ...this.remote,
      visibility: liveRepo.private ? 'private' : 'public',
    })

    if (this.#credentials === undefined) {
      throw new Error(`MISSING_REMOTE_CREDENTIALS: Hugging Face remote "${this.remote.id}" requires a token to push`)
    }

    const basePrefix = packRemotePrefix(verified.manifest.packId, verified.manifest.version)
    const filesToUpload: { path: string; bytes: Uint8Array; sha256: string }[] = []

    for (const file of verified.manifest.payloadFiles) {
      const srcPath = resolveContainedPath(resolve(verified.bundleDir, 'payload'), file.path)
      const buf = await readFile(srcPath)
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      filesToUpload.push({
        path: this.#repoPath(`${basePrefix}/payload/${file.path}`),
        bytes,
        sha256: file.sha256,
      })
    }

    // Fail closed if any referenced media blob is missing both remotely and locally,
    // and verify any pre-existing remote object before reusing it.
    const checkedMediaHashes = new Set<string>()
    for (const ref of verified.manifest.mediaRefs) {
      if (checkedMediaHashes.has(ref.sha256)) continue
      const remoteMediaPath = this.#repoPath(mediaRemoteKey(ref.sha256))
      const alreadyRemote = await this.#verifyExistingRemoteMedia(remoteMediaPath, ref)
      if (!alreadyRemote) {
        const bytes = await readRequiredLocalMediaBlob(ref, options?.mediaBlobStore, this.remote.id)
        filesToUpload.push({
          path: remoteMediaPath,
          bytes,
          sha256: ref.sha256,
        })
      }
      checkedMediaHashes.add(ref.sha256)
    }

    const checksumsBuf = await readFile(resolve(verified.bundleDir, 'checksums.json'))
    const checksumsBytes = new Uint8Array(checksumsBuf.buffer, checksumsBuf.byteOffset, checksumsBuf.byteLength)
    filesToUpload.push({
      path: this.#repoPath(`${basePrefix}/checksums.json`),
      bytes: checksumsBytes,
      sha256: computeSha256Hex(checksumsBytes),
    })

    const manifestBuf = await readFile(resolve(verified.bundleDir, 'manifest.json'))
    const manifestBytes = new Uint8Array(manifestBuf.buffer, manifestBuf.byteOffset, manifestBuf.byteLength)
    filesToUpload.push({
      path: this.#repoPath(`${basePrefix}/manifest.json`),
      bytes: manifestBytes,
      sha256: verified.manifestSha256,
    })

    const plural = hfRepoPlural(this.remote.repoType)
    const uploadModeByPath = new Map<string, 'regular' | 'lfs'>()

    const preuploadUrl = `${this.#endpoint}/api/${plural}/${this.remote.repoId}/preupload/${encodeURIComponent(this.remote.branch)}`
    const preuploadResp = await this.#fetchImpl(preuploadUrl, {
      method: 'POST',
      headers: this.#authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        files: filesToUpload.map(file => ({
          path: file.path,
          size: file.bytes.byteLength,
          sample: Buffer.from(file.bytes.subarray(0, Math.min(512, file.bytes.byteLength))).toString('base64'),
        })),
      }),
    })
    if (preuploadResp.ok) {
      const parsedPreupload = hfPreuploadResponseSchema.parse(await preuploadResp.json())
      for (const fileInfo of parsedPreupload.files) {
        uploadModeByPath.set(fileInfo.path, fileInfo.uploadMode)
      }
    } else {
      await cancelBodyQuietly(preuploadResp)
      if (preuploadResp.status !== 404) {
        throw new Error(`HF_PREUPLOAD_FAILED: preupload check failed (${preuploadResp.status})`)
      }
    }

    const lfsFiles = filesToUpload.filter(
      file => (uploadModeByPath.get(file.path) ?? (file.bytes.byteLength >= this.#lfsThresholdBytes ? 'lfs' : 'regular')) === 'lfs',
    )

    if (lfsFiles.length > 0) {
      const lfsBatchUrl = `${this.#endpoint}/${hfResolvePrefix(this.remote.repoType)}${this.remote.repoId}.git/info/lfs/objects/batch`
      const lfsResp = await this.#fetchImpl(lfsBatchUrl, {
        method: 'POST',
        headers: this.#authHeaders({
          accept: 'application/vnd.git-lfs+json',
          'content-type': 'application/vnd.git-lfs+json',
        }),
        body: JSON.stringify({
          operation: 'upload',
          transfers: ['basic'],
          hash_algo: 'sha256',
          objects: lfsFiles.map(file => ({ oid: file.sha256, size: file.bytes.byteLength })),
        }),
      })
      if (!lfsResp.ok) {
        await cancelBodyQuietly(lfsResp)
        throw new Error(`HF_LFS_BATCH_FAILED: LFS batch request failed (${lfsResp.status})`)
      }
      const batch = hfLfsBatchResponseSchema.parse(await lfsResp.json())
      const fileByOid = new Map(lfsFiles.map(file => [file.sha256, file]))
      const returnedOids = new Set(batch.objects.map(obj => obj.oid))

      for (const file of lfsFiles) {
        if (!returnedOids.has(file.sha256)) {
          throw new Error(`HF_LFS_BATCH_MISSING_OBJECT: LFS batch omitted requested oid ${file.sha256}`)
        }
      }

      for (const obj of batch.objects) {
        if (obj.error !== undefined) {
          throw new Error(
            `HF_LFS_OBJECT_ERROR: LFS rejected object ${obj.oid} (${obj.error.code}): ${obj.error.message}`,
          )
        }
        if (obj.actions !== undefined && obj.actions.upload === undefined) {
          throw new Error(
            `HF_LFS_MISSING_UPLOAD_ACTION: LFS batch returned actions without upload href for object ${obj.oid}`,
          )
        }
        if (obj.actions === undefined) {
          if (obj.authenticated === false) {
            throw new Error(
              `HF_LFS_MISSING_UPLOAD_ACTION: unauthenticated LFS object ${obj.oid} missing upload action`,
            )
          }
          // Per Git LFS Batch API, omitted `actions` with no error means object is already stored remotely.
          continue
        }

        const uploadAction = obj.actions.upload!
        assertHttpOrHttpsUrl(uploadAction.href, `LFS upload href for ${obj.oid}`)
        const file = fileByOid.get(obj.oid)
        if (file === undefined) continue

        const uploadBody = new Uint8Array(file.bytes.byteLength)
        uploadBody.set(file.bytes)
        const putResp = await this.#fetchImpl(uploadAction.href, {
          method: 'PUT',
          headers: uploadAction.header ?? {},
          body: uploadBody,
        })
        await cancelBodyQuietly(putResp)
        if (!putResp.ok) {
          throw new Error(`HF_LFS_UPLOAD_FAILED: failed to upload LFS object ${obj.oid} (${putResp.status})`)
        }
      }
    }

    const lfsPathSet = new Set(lfsFiles.map(file => file.path))
    const ndjsonLines: string[] = [
      JSON.stringify({
        key: 'header',
        value: {
          summary: `Publish ClinMesh pack ${verified.manifest.packId}@${verified.manifest.version}`,
          description: `schemaVersion=${verified.manifest.schemaVersion}; classification=${verified.manifest.assetManifest.classification}`,
        },
      }),
    ]

    for (const file of filesToUpload) {
      if (lfsPathSet.has(file.path)) {
        ndjsonLines.push(
          JSON.stringify({
            key: 'lfsFile',
            value: {
              path: file.path,
              algo: 'sha256',
              oid: file.sha256,
              size: file.bytes.byteLength,
            },
          }),
        )
      } else {
        ndjsonLines.push(
          JSON.stringify({
            key: 'file',
            value: {
              path: file.path,
              encoding: 'base64',
              content: Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).toString('base64'),
            },
          }),
        )
      }
    }

    const commitUrl = `${this.#endpoint}/api/${plural}/${this.remote.repoId}/commit/${encodeURIComponent(this.remote.branch)}`
    const commitResp = await this.#fetchImpl(commitUrl, {
      method: 'POST',
      headers: this.#authHeaders({ 'content-type': 'application/x-ndjson' }),
      body: `${ndjsonLines.join('\n')}\n`,
    })
    await cancelBodyQuietly(commitResp)
    if (!commitResp.ok) {
      throw new Error(`HF_COMMIT_FAILED: failed to commit pack to "${this.remote.repoId}" (${commitResp.status})`)
    }

    return verified.manifest
  }

  async #downloadFile(repoRelPath: string): Promise<Uint8Array> {
    const url = this.#resolveUrl(repoRelPath)
    const resp = await this.#fetchImpl(url, {
      method: 'GET',
      headers: this.#authHeaders(),
    })
    if (!resp.ok) {
      await cancelBodyQuietly(resp)
      throw new Error(`HF_DOWNLOAD_FAILED: failed to download "${repoRelPath}" (${resp.status})`)
    }
    return new Uint8Array(await resp.arrayBuffer())
  }

  async pullPack(
    packId: string,
    version: string,
    targetBundleDir: string,
    options?: PullPackOptions,
  ): Promise<ClinMeshPackManifest> {
    const basePrefix = packRemotePrefix(packId, version)
    const targetDir = resolve(targetBundleDir)
    const targetPayloadDir = resolve(targetDir, 'payload')
    await mkdir(targetPayloadDir, { recursive: true })

    const manifestBytes = await this.#downloadFile(this.#repoPath(`${basePrefix}/manifest.json`))
    const manifest = clinMeshPackManifestSchema.parse(JSON.parse(Buffer.from(manifestBytes).toString('utf8')))
    assertPulledPackIdentity(manifest, packId, version)
    const checksumsBytes = await this.#downloadFile(this.#repoPath(`${basePrefix}/checksums.json`))

    await atomicWriteFile(resolve(targetDir, 'manifest.json'), manifestBytes)
    await atomicWriteFile(resolve(targetDir, 'checksums.json'), checksumsBytes)

    for (const file of manifest.payloadFiles) {
      const payloadBytes = await this.#downloadFile(this.#repoPath(`${basePrefix}/payload/${file.path}`))
      const destPath = resolveContainedPath(targetPayloadDir, file.path)
      await atomicWriteFile(destPath, payloadBytes)
    }

    const verified = await verifyBundleDirectory(targetDir)

    if (options?.downloadMedia === true && options.mediaBlobStore !== undefined) {
      await ensureVerifiedLocalMediaBlobs(
        verified.manifest.mediaRefs,
        options.mediaBlobStore,
        ref => this.#downloadFile(this.#repoPath(mediaRemoteKey(ref.sha256))),
      )
    }

    return verified.manifest
  }

  async listPacks(): Promise<RemotePackSummary[]> {
    const plural = hfRepoPlural(this.remote.repoType)
    const packsPath = this.#repoPath('packs')
    const encodedPacksPath = packsPath.split('/').map(encodeURIComponent).join('/')
    const url = `${this.#endpoint}/api/${plural}/${this.remote.repoId}/tree/${encodeURIComponent(this.remote.branch)}/${encodedPacksPath}?recursive=true`
    const resp = await this.#fetchImpl(url, {
      method: 'GET',
      headers: this.#authHeaders({ accept: 'application/json' }),
    })
    if (resp.status === 404) {
      await cancelBodyQuietly(resp)
      return []
    }
    if (!resp.ok) {
      await cancelBodyQuietly(resp)
      throw new Error(`HF_LIST_FAILED: failed to list packs in "${this.remote.repoId}" (${resp.status})`)
    }

    const entries = hfTreeEntrySchema.parse(await resp.json())
    const manifestPaths = entries
      .filter(entry => entry.type === 'file' && isTopLevelPackManifestKey(entry.path, this.#pathPrefix))
      .map(entry => entry.path)

    const summaries: RemotePackSummary[] = []
    for (const manifestPath of manifestPaths) {
      const bytes = await this.#downloadFile(manifestPath)
      const manifest = clinMeshPackManifestSchema.parse(JSON.parse(Buffer.from(bytes).toString('utf8')))
      summaries.push({
        packId: manifest.packId,
        version: manifest.version,
        packKind: manifest.packKind,
        manifestSha256: computeSha256Hex(bytes),
        createdAt: manifest.createdAt,
      })
    }

    return sortPackSummaries(summaries)
  }
}

// ── 4. HTTPS Release Remote Adapter (Read-Only) ───────────────────────────────

const httpsIndexItemSchema = z.object({
  packId: z.string().min(1),
  version: z.string().min(1),
  packKind: packKindSchema,
  manifestSha256: sha256HexSchema.optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

const httpsIndexSchema = z.union([
  z.array(httpsIndexItemSchema),
  z.object({ packs: z.array(httpsIndexItemSchema) }).strict(),
])

export interface HttpsReleaseAdapterOptions {
  readonly remote: HttpsReleaseRemoteConfig
  readonly fetchImpl?: typeof fetch
}

export class HttpsReleaseAdapter implements ArtifactDistributionPort {
  readonly remote: HttpsReleaseRemoteConfig
  readonly #baseUrl: string
  readonly #fetchImpl: typeof fetch

  constructor(options: HttpsReleaseAdapterOptions) {
    this.remote = httpsReleaseRemoteConfigSchema.parse(options.remote)
    this.#baseUrl = this.remote.baseUrl.replace(/\/+$/, '')
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async pushPack(): Promise<ClinMeshPackManifest> {
    throw new Error(`REMOTE_READ_ONLY: https-release remote "${this.remote.id}" is read-only and does not accept push`)
  }

  async #fetchBytes(relPath: string): Promise<Uint8Array> {
    const safe = assertSafeStorageKey(relPath)
    const encoded = safe.split('/').map(encodeURIComponent).join('/')
    const resp = await this.#fetchImpl(`${this.#baseUrl}/${encoded}`, { method: 'GET' })
    if (!resp.ok) {
      await cancelBodyQuietly(resp)
      throw new Error(`HTTPS_RELEASE_FETCH_FAILED: GET "${safe}" returned ${resp.status}`)
    }
    return new Uint8Array(await resp.arrayBuffer())
  }

  async pullPack(
    packId: string,
    version: string,
    targetBundleDir: string,
    options?: PullPackOptions,
  ): Promise<ClinMeshPackManifest> {
    const basePrefix = packRemotePrefix(packId, version)
    const targetDir = resolve(targetBundleDir)
    const targetPayloadDir = resolve(targetDir, 'payload')
    await mkdir(targetPayloadDir, { recursive: true })

    const manifestBytes = await this.#fetchBytes(`${basePrefix}/manifest.json`)
    const manifest = clinMeshPackManifestSchema.parse(JSON.parse(Buffer.from(manifestBytes).toString('utf8')))
    assertPulledPackIdentity(manifest, packId, version)
    const checksumsBytes = await this.#fetchBytes(`${basePrefix}/checksums.json`)

    await atomicWriteFile(resolve(targetDir, 'manifest.json'), manifestBytes)
    await atomicWriteFile(resolve(targetDir, 'checksums.json'), checksumsBytes)

    for (const file of manifest.payloadFiles) {
      const payloadBytes = await this.#fetchBytes(`${basePrefix}/payload/${file.path}`)
      const destPath = resolveContainedPath(targetPayloadDir, file.path)
      await atomicWriteFile(destPath, payloadBytes)
    }

    const verified = await verifyBundleDirectory(targetDir)

    if (options?.downloadMedia === true && options.mediaBlobStore !== undefined) {
      await ensureVerifiedLocalMediaBlobs(
        verified.manifest.mediaRefs,
        options.mediaBlobStore,
        ref => this.#fetchBytes(mediaRemoteKey(ref.sha256)),
      )
    }

    return verified.manifest
  }

  async listPacks(): Promise<RemotePackSummary[]> {
    const resp = await this.#fetchImpl(`${this.#baseUrl}/index.json`, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
    if (resp.status === 404) {
      await cancelBodyQuietly(resp)
      return []
    }
    if (!resp.ok) {
      await cancelBodyQuietly(resp)
      throw new Error(`HTTPS_RELEASE_INDEX_FAILED: GET index.json returned ${resp.status}`)
    }
    const parsed = httpsIndexSchema.parse(await resp.json())
    const list = Array.isArray(parsed) ? parsed : parsed.packs
    return sortPackSummaries(
      list.map(item => ({
        packId: item.packId,
        version: item.version,
        packKind: item.packKind,
        ...(item.manifestSha256 !== undefined ? { manifestSha256: item.manifestSha256 } : {}),
        ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
      })),
    )
  }
}

export interface CreateAdapterOptions {
  readonly credentialStore?: RemoteCredentialStore
  readonly fetchImpl?: typeof fetch
  readonly s3BlobStore?: S3BlobStore
}

export async function createArtifactDistributionAdapter(
  remoteInput: ArtifactRemoteConfig,
  options?: CreateAdapterOptions,
): Promise<ArtifactDistributionPort> {
  const remote = artifactRemoteConfigSchema.parse(remoteInput)
  switch (remote.kind) {
    case 'local':
      return new LocalRemoteAdapter(remote)
    case 's3': {
      const credentials = options?.s3BlobStore === undefined
        ? await options?.credentialStore?.getS3(remote.id)
        : undefined
      return new S3RemoteAdapter({
        remote,
        ...(credentials !== undefined ? { credentials } : {}),
        ...(options?.s3BlobStore !== undefined ? { blobStore: options.s3BlobStore } : {}),
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
    }
    case 'huggingface': {
      const credentials = await options?.credentialStore?.getHuggingFace(remote.id)
      return new HuggingFaceRemoteAdapter({
        remote,
        ...(credentials !== undefined ? { credentials } : {}),
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
    }
    case 'https-release':
      return new HttpsReleaseAdapter({
        remote,
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
  }
}
