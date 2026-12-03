import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  clinMeshAssetManifestSchema,
  clinMeshPackManifestSchema,
  isSafeSingleSegmentId,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
  type ClinMeshPackManifest,
  type PackKind,
} from '@clinmesh/contracts/data-foundation'
import type {
  CatalogAssetRecord,
  CatalogPackActivationRecord,
  CatalogValidationRunRecord,
  DataCatalogStore,
} from './catalog.ts'
import {
  createArtifactDistributionAdapter,
  unpackAndVerifyBundle,
  verifyBundleDirectory,
  type ArtifactDistributionPort,
} from './distribution.ts'
import type { RemoteCredentialStore } from './secrets.ts'
import {
  assertSafeStorageKey,
  atomicWriteFile,
  computeFileSha256AndSize,
  computeSha256Hex,
  contentAddressedBlobKey,
  renameWithRetry,
  type BlobStorePort,
} from './storage.ts'

// ── Decoupled ReferenceProviderPort (cn-health & future health-reference-data) ─

export type ReferenceDomain = 'diagnosis' | 'medication' | 'laboratory' | 'service' | 'unit' | 'other'

export interface ReferenceCodeRecord {
  readonly id: string
  readonly code: string
  readonly display: string
  readonly system: string
  readonly version: string
  readonly domain: ReferenceDomain
  readonly status: 'active' | 'inactive'
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ReferenceSearchQuery {
  readonly query?: string
  readonly code?: string
  readonly system?: string
  readonly page?: number
  readonly pageSize?: number
}

export interface ReferenceSearchPage<Item = ReferenceCodeRecord> {
  readonly releaseId: string
  readonly items: readonly Item[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
}

export interface ReferenceReleaseMetadata {
  readonly providerId: string
  readonly releaseId: string
  readonly version: string
  readonly country?: string
  readonly locale?: string
  readonly contentHash: string
  readonly publishedAt?: string
  readonly domains: readonly ReferenceDomain[]
}

export interface ReferenceProviderPort {
  readonly providerId: string
  getReleaseMetadata(releaseId?: string): Promise<ReferenceReleaseMetadata | undefined>
  listReleases(): Promise<readonly ReferenceReleaseMetadata[]>
  lookupDiagnosis(query: ReferenceSearchQuery, releaseId?: string): Promise<ReferenceSearchPage>
  lookupMedication(query: ReferenceSearchQuery, releaseId?: string): Promise<ReferenceSearchPage>
  lookupLaboratoryOrService(
    domain: 'laboratory' | 'service',
    query: ReferenceSearchQuery,
    releaseId?: string,
  ): Promise<ReferenceSearchPage>
  getByCode(
    domain: ReferenceDomain,
    code: string,
    options?: { readonly system?: string; readonly releaseId?: string },
  ): Promise<ReferenceCodeRecord | undefined>
}

// ── DataPackManager ───────────────────────────────────────────────────────────

export interface InstalledPackRecord {
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly installDir: string
  readonly bundleDir: string
  readonly payloadDir: string
  readonly manifest: ClinMeshPackManifest
  readonly registered: boolean
}

export interface DiscoveredPackRecord {
  readonly remoteId: string
  readonly remoteLabel: string
  readonly remoteKind: ArtifactRemoteConfig['kind']
  readonly remoteVisibility: ArtifactRemoteConfig['visibility']
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly manifestSha256?: string
  readonly createdAt?: string
  readonly installed: boolean
}

export interface PackVerificationReport {
  readonly packId: string
  readonly version: string
  readonly valid: boolean
  readonly verifiedPayloadFiles: number
  readonly verifiedMediaBlobs: number
  readonly errors: readonly string[]
}

export interface PackInspectionReport {
  readonly packId: string
  readonly version: string
  readonly installed: boolean
  readonly installDir?: string
  readonly manifest?: ClinMeshPackManifest
  readonly assetRecord?: CatalogAssetRecord
  readonly verification?: PackVerificationReport
  readonly activeScopes: readonly CatalogPackActivationRecord[]
  readonly validationRuns: readonly CatalogValidationRunRecord[]
}

export interface PackSwitchResult {
  readonly activated: CatalogPackActivationRecord
  readonly supersededPacks: readonly CatalogPackActivationRecord[]
}

export interface BlobGcResult {
  readonly scannedKeys: number
  readonly referencedKeys: number
  readonly deletedKeys: readonly string[]
  readonly dryRun: boolean
}

export interface DataPackManagerOptions {
  readonly catalog: DataCatalogStore
  readonly blobStore: BlobStorePort
  readonly credentialStore: RemoteCredentialStore
  readonly packsRootDir?: string
  readonly fetchImpl?: typeof fetch
  readonly adapterFactory?: (remote: ArtifactRemoteConfig) => Promise<ArtifactDistributionPort> | ArtifactDistributionPort
}

function canonicalizePathForContainment(targetPath: string): string {
  const absolutePath = resolve(targetPath)
  const tailSegments: string[] = []
  let cursor = absolutePath
  while (!existsSync(cursor)) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`INVALID_PATH: path "${targetPath}" contains a dangling symlink`)
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) return absolutePath
    tailSegments.unshift(basename(cursor))
    cursor = parent
  }
  const realBase = realpathSync(cursor)
  return tailSegments.length === 0 ? realBase : join(realBase, ...tailSegments)
}

function isRelativeWithin(rel: string): boolean {
  return rel.length > 0 && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = process.platform === 'win32' ? a.toLowerCase() : a
  const normB = process.platform === 'win32' ? b.toLowerCase() : b
  if (normA === normB) return true
  if (isRelativeWithin(relative(normA, normB))) return true
  if (isRelativeWithin(relative(normB, normA))) return true
  return false
}

function resolveVerifiedRegularBundleFile(bundleDir: string, relPosix: string): string {
  const safeKey = assertSafeStorageKey(relPosix)
  const absRoot = resolve(bundleDir)
  const realRoot = realpathSync(absRoot)
  const segments = safeKey.split('/')

  let cursor = absRoot
  for (let idx = 0; idx < segments.length; idx += 1) {
    cursor = resolve(cursor, segments[idx]!)
    const isFinal = idx === segments.length - 1
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(cursor)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`PACK_TAMPER_DETECTED: required bundle file "${safeKey}" is missing`)
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `PACK_SYMLINK_FORBIDDEN: bundle path "${safeKey}" contains forbidden symlink at "${segments.slice(0, idx + 1).join('/')}"`,
      )
    }
    if (!isFinal && !stat.isDirectory()) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: bundle path "${safeKey}" has non-directory parent segment`)
    }
    if (isFinal && !stat.isFile()) {
      throw new Error(`PACK_TAMPER_DETECTED: bundle entry "${safeKey}" must be a regular file`)
    }
  }

  const realTarget = realpathSync(cursor)
  const relReal = relative(realRoot, realTarget)
  if (relReal.length === 0 || relReal.startsWith('..') || isAbsolute(relReal)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: bundle file "${safeKey}" escapes bundle directory "${realRoot}"`)
  }
  return realTarget
}

async function copyVerifiedBundleFiles(
  sourceBundleDir: string,
  manifest: ClinMeshPackManifest,
  destBundleDir: string,
): Promise<void> {
  const absDestRoot = resolve(destBundleDir)
  await mkdir(absDestRoot, { recursive: true })

  const relPaths: string[] = [
    'manifest.json',
    'checksums.json',
    ...manifest.payloadFiles.map(entry => `payload/${assertSafeStorageKey(entry.path)}`),
  ]

  for (const relPath of relPaths) {
    const srcPath = resolveVerifiedRegularBundleFile(sourceBundleDir, relPath)
    const destPath = resolve(absDestRoot, ...relPath.split('/'))
    const relDest = relative(absDestRoot, destPath)
    if (relDest.length === 0 || relDest.startsWith('..') || isAbsolute(relDest)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: destination path "${relPath}" escapes "${absDestRoot}"`)
    }
    const buf = await readFile(srcPath)
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    await atomicWriteFile(destPath, bytes)
  }
}

async function scanPayloadDirForExtrasAndSymlinks(
  payloadDir: string,
  expectedPaths: ReadonlySet<string>,
  errors: string[],
): Promise<void> {
  if (!existsSync(payloadDir)) {
    if (expectedPaths.size > 0) {
      errors.push('Unpacked payload directory is missing')
    }
    return
  }

  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name)
      const relPosix = relative(payloadDir, fullPath).split(sep).join('/')
      if (entry.isSymbolicLink()) {
        errors.push(`Unpacked payload contains forbidden symlink: ${relPosix}`)
        continue
      }
      if (entry.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (entry.isFile() && !expectedPaths.has(relPosix)) {
        errors.push(`Unpacked payload contains unmanifested file: ${relPosix}`)
      }
    }
  }

  await walk(payloadDir)
}

export class DataPackManager {
  readonly catalog: DataCatalogStore
  readonly blobStore: BlobStorePort
  readonly credentialStore: RemoteCredentialStore
  readonly packsRootDir: string
  readonly #fetchImpl: typeof fetch | undefined
  readonly #adapterFactory: DataPackManagerOptions['adapterFactory']

  constructor(options: DataPackManagerOptions) {
    this.catalog = options.catalog
    this.blobStore = options.blobStore
    this.credentialStore = options.credentialStore
    this.packsRootDir = resolve(options.packsRootDir ?? resolve(process.cwd(), '.data/packs'))
    this.#fetchImpl = options.fetchImpl
    this.#adapterFactory = options.adapterFactory
  }

  #resolveRemoteOrThrow(remoteId: string): ArtifactRemoteConfig {
    const remote = this.catalog.getRemote(remoteId)
    if (remote === undefined) {
      throw new Error(`REMOTE_NOT_FOUND: remote "${remoteId}" is not registered in catalog`)
    }
    return remote
  }

  async #getAdapter(remoteId: string): Promise<ArtifactDistributionPort> {
    const remote = this.#resolveRemoteOrThrow(remoteId)
    if (this.#adapterFactory !== undefined) {
      return await this.#adapterFactory(remote)
    }
    return createArtifactDistributionAdapter(remote, {
      credentialStore: this.credentialStore,
      ...(this.#fetchImpl !== undefined ? { fetchImpl: this.#fetchImpl } : {}),
    })
  }

  #packInstallDirs(packId: string, version: string): {
    readonly safePackId: string
    readonly safeVersion: string
    readonly installDir: string
    readonly bundleDir: string
    readonly payloadDir: string
  } {
    if (!isSafeSingleSegmentId(packId)) {
      throw new Error(`INVALID_PACK_ID: packId "${packId}" must be a single path-safe segment`)
    }
    if (!isSafeSingleSegmentId(version)) {
      throw new Error(`INVALID_PACK_VERSION: version "${version}" must be a single path-safe segment`)
    }
    const installDir = resolve(this.packsRootDir, packId, version)
    return {
      safePackId: packId,
      safeVersion: version,
      installDir,
      bundleDir: resolve(installDir, 'bundle'),
      payloadDir: resolve(installDir, 'payload'),
    }
  }

  registerManifest(manifestInput: ClinMeshAssetManifest): CatalogAssetRecord {
    const manifest = clinMeshAssetManifestSchema.parse(manifestInput)
    return this.catalog.registerAsset(manifest)
  }

  async discoverPacks(remoteId?: string): Promise<DiscoveredPackRecord[]> {
    const remotes = remoteId !== undefined
      ? [this.#resolveRemoteOrThrow(remoteId)]
      : this.catalog.listRemotes()

    const discovered: DiscoveredPackRecord[] = []
    for (const remote of remotes) {
      const adapter = this.#adapterFactory !== undefined
        ? await this.#adapterFactory(remote)
        : await createArtifactDistributionAdapter(remote, {
            credentialStore: this.credentialStore,
            ...(this.#fetchImpl !== undefined ? { fetchImpl: this.#fetchImpl } : {}),
          })
      const packs = await adapter.listPacks()
      for (const pack of packs) {
        const dirs = this.#packInstallDirs(pack.packId, pack.version)
        discovered.push({
          remoteId: remote.id,
          remoteLabel: remote.label,
          remoteKind: remote.kind,
          remoteVisibility: remote.visibility,
          packId: pack.packId,
          version: pack.version,
          packKind: pack.packKind,
          ...(pack.manifestSha256 !== undefined ? { manifestSha256: pack.manifestSha256 } : {}),
          ...(pack.createdAt !== undefined ? { createdAt: pack.createdAt } : {}),
          installed: existsSync(resolve(dirs.bundleDir, 'manifest.json')),
        })
      }
    }

    discovered.sort((a, b) => {
      if (a.remoteId !== b.remoteId) return a.remoteId < b.remoteId ? -1 : 1
      if (a.packId !== b.packId) return a.packId < b.packId ? -1 : 1
      return a.version < b.version ? -1 : a.version > b.version ? 1 : 0
    })
    return discovered
  }

  async inspectPack(
    packId: string,
    version: string,
    options?: { readonly verifyMediaBlobs?: boolean },
  ): Promise<PackInspectionReport | undefined> {
    const dirs = this.#packInstallDirs(packId, version)
    const manifestPath = resolve(dirs.bundleDir, 'manifest.json')
    const installed = existsSync(manifestPath)

    let manifest: ClinMeshPackManifest | undefined
    let verification: PackVerificationReport | undefined
    if (installed) {
      verification = await this.verifyInstalledPack(packId, version, options)
      try {
        const raw = await readFile(manifestPath, 'utf8')
        manifest = clinMeshPackManifestSchema.parse(JSON.parse(raw))
      } catch {
        // Tampered manifest is already captured inside verification.errors
      }
    }

    const assetId = manifest?.assetManifest.id ?? packId
    const assetVersion = manifest?.assetManifest.version ?? version
    const assetRecord = this.catalog.getAsset(assetId, assetVersion)

    const activeScopes = this.catalog
      .listActivePacks()
      .filter(record => record.packId === packId && record.version === version)
    const validationRuns = this.catalog.listValidationRuns({
      assetId,
      assetVersion,
    })

    if (!installed && assetRecord === undefined && activeScopes.length === 0) {
      return undefined
    }

    return {
      packId,
      version,
      installed,
      ...(installed ? { installDir: dirs.installDir } : {}),
      ...(manifest !== undefined ? { manifest } : {}),
      ...(assetRecord !== undefined ? { assetRecord } : {}),
      ...(verification !== undefined ? { verification } : {}),
      activeScopes,
      validationRuns,
    }
  }

  async publishToRemote(input: {
    readonly remoteId: string
    readonly bundleDir: string
  }): Promise<{ readonly manifest: ClinMeshPackManifest; readonly assetRecord: CatalogAssetRecord }> {
    const adapter = await this.#getAdapter(input.remoteId)
    const manifest = await adapter.pushPack(input.bundleDir, {
      mediaBlobStore: this.blobStore,
    })
    const assetRecord = this.catalog.registerAsset(manifest.assetManifest)
    return { manifest, assetRecord }
  }

  async #assertImmutableReinstallCompatible(
    packId: string,
    version: string,
    dirs: { readonly bundleDir: string },
    incomingManifestSha256: string,
  ): Promise<void> {
    const existingManifestPath = resolve(dirs.bundleDir, 'manifest.json')
    if (existsSync(existingManifestPath)) {
      let existingManifestSha256: string | undefined
      try {
        const existingRaw = await readFile(existingManifestPath)
        // Parse to confirm the existing manifest.json itself is intact before comparing its digest.
        clinMeshPackManifestSchema.parse(JSON.parse(existingRaw.toString('utf8')))
        existingManifestSha256 = computeSha256Hex(
          new Uint8Array(existingRaw.buffer, existingRaw.byteOffset, existingRaw.byteLength),
        )
      } catch {
        // Corrupt on-disk manifest may be repaired by a byte-identical recovery reinstall verified against catalog below.
        existingManifestSha256 = undefined
      }
      if (existingManifestSha256 !== undefined && existingManifestSha256 !== incomingManifestSha256) {
        throw new Error(
          `PACK_IMMUTABLE_VERSION_CONFLICT: pack ${packId}@${version} is already installed with different content (existing manifest sha256 ${existingManifestSha256}, incoming ${incomingManifestSha256})`,
        )
      }
    }

    const existingCatalog = this.catalog.getAsset(packId, version)
    if (
      existingCatalog !== undefined
      && existingCatalog.manifest.storage.uri === `pack://${packId}@${version}`
      && existingCatalog.manifest.storage.sha256 !== undefined
      && existingCatalog.manifest.storage.sha256 !== incomingManifestSha256
    ) {
      throw new Error(
        `PACK_IMMUTABLE_VERSION_CONFLICT: catalog asset ${packId}@${version} is already registered with different manifest sha256 (${existingCatalog.manifest.storage.sha256} !== ${incomingManifestSha256})`,
      )
    }
  }

  async installFromRemote(input: {
    readonly remoteId: string
    readonly packId: string
    readonly version: string
    readonly downloadMedia?: boolean
  }): Promise<InstalledPackRecord> {
    const adapter = await this.#getAdapter(input.remoteId)
    const dirs = this.#packInstallDirs(input.packId, input.version)
    const stagingDir = resolve(this.packsRootDir, '.staging', `${dirs.safePackId}-${dirs.safeVersion}-${randomUUID()}`)
    const stagingBundleDir = resolve(stagingDir, 'bundle')
    const stagingPayloadDir = resolve(stagingDir, 'payload')
    await mkdir(stagingBundleDir, { recursive: true })

    let backupDir: string | undefined
    let swappedIntoPlace = false

    try {
      const manifest = await adapter.pullPack(input.packId, input.version, stagingBundleDir, {
        mediaBlobStore: this.blobStore,
        ...(input.downloadMedia !== undefined ? { downloadMedia: input.downloadMedia } : {}),
      })
      await unpackAndVerifyBundle(stagingBundleDir, stagingPayloadDir)
      const verifiedStaging = await verifyBundleDirectory(stagingBundleDir)
      await this.#assertImmutableReinstallCompatible(
        manifest.packId,
        manifest.version,
        dirs,
        verifiedStaging.manifestSha256,
      )

      await mkdir(dirname(dirs.installDir), { recursive: true })
      if (existsSync(dirs.installDir)) {
        backupDir = resolve(this.packsRootDir, '.backup', `${dirs.safePackId}-${dirs.safeVersion}-${randomUUID()}`)
        await mkdir(dirname(backupDir), { recursive: true })
        await renameWithRetry(dirs.installDir, backupDir)
      }

      await renameWithRetry(stagingDir, dirs.installDir)
      swappedIntoPlace = true

      await verifyBundleDirectory(dirs.bundleDir)

      const updatedManifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
        ...manifest.assetManifest,
        storage: {
          ...manifest.assetManifest.storage,
          uri: `pack://${manifest.packId}@${manifest.version}`,
          sha256: verifiedStaging.manifestSha256,
        },
      })
      this.catalog.registerAsset(updatedManifest)

      if (backupDir !== undefined) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }

      return {
        packId: manifest.packId,
        version: manifest.version,
        packKind: manifest.packKind,
        installDir: dirs.installDir,
        bundleDir: dirs.bundleDir,
        payloadDir: dirs.payloadDir,
        manifest,
        registered: true,
      }
    } catch (error: unknown) {
      if (swappedIntoPlace) {
        await rm(dirs.installDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (backupDir !== undefined && existsSync(backupDir)) {
        await renameWithRetry(backupDir, dirs.installDir).catch(() => undefined)
      }
      throw error
    } finally {
      if (!swappedIntoPlace) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  async installFromBundleDir(sourceBundleDir: string): Promise<InstalledPackRecord> {
    const absSourceBundleDir = resolve(sourceBundleDir)
    // Reject symlinks on manifest.json and checksums.json before parsing/verifying.
    resolveVerifiedRegularBundleFile(absSourceBundleDir, 'manifest.json')
    resolveVerifiedRegularBundleFile(absSourceBundleDir, 'checksums.json')

    const verifiedSource = await verifyBundleDirectory(absSourceBundleDir)
    const manifest = verifiedSource.manifest
    const dirs = this.#packInstallDirs(manifest.packId, manifest.version)
    await this.#assertImmutableReinstallCompatible(
      manifest.packId,
      manifest.version,
      dirs,
      verifiedSource.manifestSha256,
    )

    const stagingDir = resolve(
      this.packsRootDir,
      '.staging',
      `${dirs.safePackId}-${dirs.safeVersion}-${randomUUID()}`,
    )
    const stagingBundleDir = resolve(stagingDir, 'bundle')
    const stagingPayloadDir = resolve(stagingDir, 'payload')
    await mkdir(stagingDir, { recursive: true })

    let backupDir: string | undefined
    let swappedIntoPlace = false

    try {
      // Manifest-only copy: copies ONLY verified manifest.json, checksums.json, and manifest.payloadFiles.
      await copyVerifiedBundleFiles(verifiedSource.bundleDir, manifest, stagingBundleDir)
      await unpackAndVerifyBundle(stagingBundleDir, stagingPayloadDir)
      const verifiedStaging = await verifyBundleDirectory(stagingBundleDir)

      await mkdir(dirname(dirs.installDir), { recursive: true })
      if (existsSync(dirs.installDir)) {
        backupDir = resolve(
          this.packsRootDir,
          '.backup',
          `${dirs.safePackId}-${dirs.safeVersion}-${randomUUID()}`,
        )
        await mkdir(dirname(backupDir), { recursive: true })
        await renameWithRetry(dirs.installDir, backupDir)
      }

      await renameWithRetry(stagingDir, dirs.installDir)
      swappedIntoPlace = true

      await verifyBundleDirectory(dirs.bundleDir)

      const updatedManifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
        ...manifest.assetManifest,
        storage: {
          ...manifest.assetManifest.storage,
          uri: `pack://${manifest.packId}@${manifest.version}`,
          sha256: verifiedStaging.manifestSha256,
        },
      })
      this.catalog.registerAsset(updatedManifest)

      if (backupDir !== undefined) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }

      return {
        packId: manifest.packId,
        version: manifest.version,
        packKind: manifest.packKind,
        installDir: dirs.installDir,
        bundleDir: dirs.bundleDir,
        payloadDir: dirs.payloadDir,
        manifest,
        registered: true,
      }
    } catch (error: unknown) {
      if (swappedIntoPlace) {
        await rm(dirs.installDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (backupDir !== undefined && existsSync(backupDir)) {
        await renameWithRetry(backupDir, dirs.installDir).catch(() => undefined)
      }
      throw error
    } finally {
      if (!swappedIntoPlace) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  async exportInstalledPackToDir(
    packId: string,
    version: string,
    outputDirInput: string,
  ): Promise<{
    readonly packId: string
    readonly version: string
    readonly packKind: PackKind
    readonly outputDir: string
    readonly manifestSha256: string
    readonly verifiedFileCount: number
  }> {
    if (outputDirInput.includes('\0')) {
      throw new Error('INVALID_PATH: export outputDir contains illegal NUL characters')
    }
    const dirs = this.#packInstallDirs(packId, version)
    const outputDir = resolve(outputDirInput)
    if (dirname(outputDir) === outputDir) {
      throw new Error('INVALID_PATH: export outputDir must not be a filesystem root')
    }
    const canonOutputDir = canonicalizePathForContainment(outputDir)
    if (existsSync(canonOutputDir) && !lstatSync(canonOutputDir).isDirectory()) {
      throw new Error(
        `INVALID_PATH: export outputDir "${outputDir}" must not overwrite an existing regular file`,
      )
    }
    const protectedDirs = [
      this.packsRootDir,
      dirs.installDir,
      dirs.bundleDir,
      dirs.payloadDir,
    ].map(dir => canonicalizePathForContainment(dir))
    for (const protectedDir of protectedDirs) {
      if (pathsOverlap(canonOutputDir, protectedDir)) {
        throw new Error(
          `INVALID_PATH: export outputDir "${outputDir}" must not overlap packsRootDir or installed pack directories`,
        )
      }
    }

    const verification = await this.verifyInstalledPack(packId, version)
    if (!verification.valid) {
      throw new Error(
        `PACK_TAMPER_DETECTED: cannot export pack ${packId}@${version}: ${verification.errors.join('; ')}`,
      )
    }
    const verifiedSource = await verifyBundleDirectory(dirs.bundleDir)
    await mkdir(dirname(outputDir), { recursive: true })
    await rm(outputDir, { recursive: true, force: true })
    await copyVerifiedBundleFiles(dirs.bundleDir, verifiedSource.manifest, outputDir)
    const verified = await verifyBundleDirectory(outputDir)
    return {
      packId: verified.manifest.packId,
      version: verified.manifest.version,
      packKind: verified.manifest.packKind,
      outputDir,
      manifestSha256: verified.manifestSha256,
      verifiedFileCount: verified.verifiedFileCount,
    }
  }

  async verifyInstalledPack(
    packId: string,
    version: string,
    options?: { readonly verifyMediaBlobs?: boolean },
  ): Promise<PackVerificationReport> {
    const dirs = this.#packInstallDirs(packId, version)
    const errors: string[] = []
    let verifiedPayloadFiles = 0
    let verifiedMediaBlobs = 0

    if (!existsSync(resolve(dirs.bundleDir, 'manifest.json'))) {
      return {
        packId,
        version,
        valid: false,
        verifiedPayloadFiles: 0,
        verifiedMediaBlobs: 0,
        errors: [`Installed pack bundle not found for ${packId}@${version}`],
      }
    }

    try {
      const verified = await verifyBundleDirectory(dirs.bundleDir)
      verifiedPayloadFiles = verified.verifiedFileCount
      const expectedPaths = new Set<string>()

      // Verify unpacked payload directory matches bundle payload checksums with no missing/tampered files.
      for (const file of verified.manifest.payloadFiles) {
        const safePath = assertSafeStorageKey(file.path)
        expectedPaths.add(safePath)
        const unpackedPath = resolve(dirs.payloadDir, ...safePath.split('/'))
        if (!existsSync(unpackedPath)) {
          errors.push(`Unpacked payload file missing: ${safePath}`)
          continue
        }
        const actual = await computeFileSha256AndSize(unpackedPath)
        if (actual.sha256 !== file.sha256 || actual.byteLength !== file.byteLength) {
          errors.push(`Unpacked payload tamper detected for ${safePath}`)
        }
      }

      // Inspect payloadDir for any unmanifested extra files or symlinks.
      await scanPayloadDirForExtrasAndSymlinks(dirs.payloadDir, expectedPaths, errors)

      if (options?.verifyMediaBlobs === true) {
        for (const ref of verified.manifest.mediaRefs) {
          const blobKey = contentAddressedBlobKey(ref.sha256)
          const ok = await this.blobStore.verifySha256(blobKey, ref.sha256)
          if (!ok) {
            errors.push(`Media blob verification failed for ${ref.mediaId} (${ref.sha256})`)
          } else {
            verifiedMediaBlobs += 1
          }
        }
      }
    } catch (error: unknown) {
      errors.push(error instanceof Error ? error.message : String(error))
    }

    return {
      packId,
      version,
      valid: errors.length === 0,
      verifiedPayloadFiles,
      verifiedMediaBlobs,
      errors,
    }
  }

  async #assertPackVerifiedAndKindMatches(
    packId: string,
    version: string,
    expectedPackKind: PackKind,
    errorCode: 'PACK_ACTIVATION_REJECTED' | 'PACK_SWITCH_REJECTED' | 'PACK_ROLLBACK_REJECTED',
  ): Promise<ClinMeshPackManifest> {
    const verification = await this.verifyInstalledPack(packId, version)
    if (!verification.valid) {
      throw new Error(
        `${errorCode}: pack ${packId}@${version} failed verification: ${verification.errors.join('; ')}`,
      )
    }
    const dirs = this.#packInstallDirs(packId, version)
    const raw = await readFile(resolve(dirs.bundleDir, 'manifest.json'), 'utf8')
    const manifest = clinMeshPackManifestSchema.parse(JSON.parse(raw))
    if (manifest.packKind !== expectedPackKind) {
      throw new Error(
        `PACK_KIND_MISMATCH: installed pack ${packId}@${version} has packKind "${manifest.packKind}", expected "${expectedPackKind}"`,
      )
    }
    return manifest
  }

  async verifyPackForLifecycle(
    packId: string,
    version: string,
    expectedPackKind: PackKind,
    action: 'activate' | 'switch' | 'rollback',
  ): Promise<ClinMeshPackManifest> {
    const errorCode = action === 'activate'
      ? 'PACK_ACTIVATION_REJECTED'
      : action === 'switch'
        ? 'PACK_SWITCH_REJECTED'
        : 'PACK_ROLLBACK_REJECTED'
    return this.#assertPackVerifiedAndKindMatches(packId, version, expectedPackKind, errorCode)
  }

  async uninstallPack(packId: string, version: string): Promise<boolean> {
    const dirs = this.#packInstallDirs(packId, version)
    const activeRefs = this.catalog
      .listActivePacks()
      .filter(rec => rec.packId === packId && rec.version === version)
    if (activeRefs.length > 0) {
      throw new Error(
        `PACK_IN_USE: cannot uninstall active pack ${packId}@${version} (active in ${activeRefs.map(r => r.scope).join(', ')})`,
      )
    }
    const existedOnDisk = existsSync(dirs.installDir)
    if (existedOnDisk) {
      await rm(dirs.installDir, { recursive: true, force: true })
    }
    const deletedAsset = this.catalog.deleteAsset(packId, version)
    this.catalog.deleteLineageForChild(packId, version)
    return existedOnDisk || deletedAsset
  }

  async activatePack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly version: string
    readonly activatedBy?: string
    readonly notes?: string
  }): Promise<CatalogPackActivationRecord> {
    await this.#assertPackVerifiedAndKindMatches(
      input.packId,
      input.version,
      input.packKind,
      'PACK_ACTIVATION_REJECTED',
    )
    return this.catalog.activatePack(input)
  }

  async switchPack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly version: string
    readonly activatedBy?: string
    readonly notes?: string
  }): Promise<PackSwitchResult> {
    await this.#assertPackVerifiedAndKindMatches(
      input.packId,
      input.version,
      input.packKind,
      'PACK_SWITCH_REJECTED',
    )
    return this.catalog.switchPack(input)
  }

  async rollbackPack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly targetVersion?: string
    readonly activatedBy?: string
    readonly notes?: string
  }): Promise<CatalogPackActivationRecord> {
    const plan = this.catalog.resolveRollbackTarget(input)
    await this.#assertPackVerifiedAndKindMatches(
      input.packId,
      plan.targetVersion,
      input.packKind,
      'PACK_ROLLBACK_REJECTED',
    )
    return this.catalog.rollbackPack(input)
  }

  async listInstalledPacks(): Promise<InstalledPackRecord[]> {
    if (!existsSync(this.packsRootDir)) return []
    const installed: InstalledPackRecord[] = []

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name === '.staging' || entry.name === '.backup') continue
        const full = resolve(dir, entry.name)
        if (!entry.isDirectory()) continue
        const bundleManifest = resolve(full, 'bundle', 'manifest.json')
        if (existsSync(bundleManifest)) {
          const raw = await readFile(bundleManifest, 'utf8')
          const manifest = clinMeshPackManifestSchema.parse(JSON.parse(raw))
          const registered =
            this.catalog.getAsset(manifest.assetManifest.id, manifest.assetManifest.version) !== undefined
          installed.push({
            packId: manifest.packId,
            version: manifest.version,
            packKind: manifest.packKind,
            installDir: full,
            bundleDir: resolve(full, 'bundle'),
            payloadDir: resolve(full, 'payload'),
            manifest,
            registered,
          })
        } else {
          await walk(full)
        }
      }
    }

    await walk(this.packsRootDir)
    installed.sort((a, b) => {
      if (a.packId !== b.packId) return a.packId < b.packId ? -1 : 1
      return a.version < b.version ? -1 : a.version > b.version ? 1 : 0
    })
    return installed
  }

  async gcUnreferencedBlobs(options?: { readonly dryRun?: boolean }): Promise<BlobGcResult> {
    const dryRun = options?.dryRun === true
    const referenced = new Set<string>()

    const installed = await this.listInstalledPacks()
    for (const pack of installed) {
      for (const ref of pack.manifest.mediaRefs) {
        referenced.add(contentAddressedBlobKey(ref.sha256))
      }
    }

    const catalogAssets = this.catalog.listAssets()
    for (const record of catalogAssets) {
      if (record.manifest.storage.sha256 !== undefined) {
        referenced.add(contentAddressedBlobKey(record.manifest.storage.sha256))
      }
      const uri = record.manifest.storage.uri
      if (uri.startsWith('blob://')) {
        referenced.add(uri.slice('blob://'.length).replace(/^\/+/, ''))
      }
    }

    const allContentBlobs = await this.blobStore.list('sha256/')
    const deletedKeys: string[] = []

    for (const entry of allContentBlobs) {
      if (referenced.has(entry.key)) continue
      if (!dryRun) {
        await this.blobStore.delete(entry.key)
      }
      deletedKeys.push(entry.key)
    }

    return {
      scannedKeys: allContentBlobs.length,
      referencedKeys: referenced.size,
      deletedKeys,
      dryRun,
    }
  }
}
