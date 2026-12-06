import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  clinMeshPackManifestSchema,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
  type ClinMeshPackManifest,
} from '@clinmesh/contracts/data-foundation'
import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import {
  profileableDatasetFormatSchema,
  type DatasetProfileReport,
  type ProfileableDatasetFormat,
} from '@clinmesh/contracts/data-sources'
import { DataCatalogStore, type CatalogAssetRecord } from '@clinmesh/data-foundation/catalog'
import {
  DataProfilerError,
  profileDatasetFile,
} from '@clinmesh/data-foundation/data-profiler'
import {
  RemoteVisibilityViolationError,
  createArtifactDistributionAdapter,
  packDirectoryToBundle,
  type ArtifactDistributionPort,
} from '@clinmesh/data-foundation/distribution'
import { DataPackManager } from '@clinmesh/data-foundation/packs'
import {
  syncWorkspaceDataCatalog,
  type SyncWorkspaceDataCatalogResult,
} from '@clinmesh/data-foundation/repo-inventory'
import {
  RemoteCredentialStore,
  redactCredential,
  type RedactedRemoteCredential,
  type RemoteCredential,
} from '@clinmesh/data-foundation/secrets'
import {
  DataSourceConnector,
  DataSourceConnectorError,
  dataSourceCredentialKey,
  type DnsLookupFn,
} from '@clinmesh/data-foundation/source-connector'
import { LocalFsBlobStore, assertSafeStorageKey } from '@clinmesh/data-foundation/storage'
import { RuntimeAssemblyStore } from '../../../kernel/index.ts'

export {
  DataProfilerError,
  DataSourceConnectorError,
  RemoteVisibilityViolationError,
  dataSourceCredentialKey,
  redactCredential,
}
export type { DnsLookupFn, RedactedRemoteCredential, RemoteCredential }

const currentDir = dirname(fileURLToPath(import.meta.url))

export function resolveWorkspaceRepoRoot(): string {
  const candidates = [
    resolve(currentDir, '../../../../../..'),
    process.cwd(),
    resolve(process.cwd(), '../..'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'data', 'manifests'))) {
      return candidate
    }
  }
  return resolve(currentDir, '../../../../../..')
}

export interface DataFoundationAdapterOptions {
  readonly catalogDatabasePath?: string
  readonly operationalDatabasePath?: string
  readonly blobRootDir?: string
  readonly packsRootDir?: string
  readonly remoteCredentialsPath?: string
  readonly runtimeAssemblyPath?: string
  readonly repoRoot?: string
  readonly dataDir?: string
  readonly runtimeDataDir?: string
  readonly allowedLocalRemoteRoots?: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly dnsLookup?: DnsLookupFn
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => Date
}

function canonicalizePath(targetPath: string): string {
  const absolutePath = resolve(targetPath)
  const tailSegments: string[] = []
  let cursor = absolutePath
  while (!existsSync(cursor)) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`INVALID_PATH: path "${targetPath}" contains a dangling symlink`)
      }
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOTDIR') {
        throw new Error(`INVALID_PATH: path "${targetPath}" traverses through a non-directory file`)
      }
      if (code !== 'ENOENT') {
        throw error
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) return absolutePath
    tailSegments.unshift(basename(cursor))
    cursor = parent
  }
  const realBase = realpathSync(cursor)
  if (tailSegments.length > 0 && !lstatSync(realBase).isDirectory()) {
    throw new Error(`INVALID_PATH: path "${targetPath}" traverses through a non-directory file`)
  }
  return tailSegments.length === 0 ? realBase : join(realBase, ...tailSegments)
}

function normalizeForComparison(pathValue: string): string {
  return process.platform === 'win32' ? pathValue.toLowerCase() : pathValue
}

function isRelativeWithin(rel: string): boolean {
  return rel.length > 0 && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function isStrictDescendant(parentDir: string, candidatePath: string): boolean {
  const normParent = normalizeForComparison(parentDir)
  const normCandidate = normalizeForComparison(candidatePath)
  if (normParent === normCandidate) return false
  return isRelativeWithin(relative(normParent, normCandidate))
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = normalizeForComparison(a)
  const normB = normalizeForComparison(b)
  if (normA === normB) return true
  if (isRelativeWithin(relative(normA, normB))) return true
  if (isRelativeWithin(relative(normB, normA))) return true
  return false
}

export class DataFoundationAdapter {
  readonly repoRoot: string
  readonly dataDir: string
  readonly runtimeDataDir: string
  readonly catalog: DataCatalogStore
  readonly blobStore: LocalFsBlobStore
  readonly credentialStore: RemoteCredentialStore
  readonly packManager: DataPackManager
  readonly assemblyStore: RuntimeAssemblyStore
  readonly #catalogDatabasePath: string
  readonly #operationalDatabasePath: string | undefined
  readonly #remoteCredentialsPath: string
  readonly #runtimeAssemblyPath: string
  readonly #allowedLocalRemoteRoots: readonly string[]
  readonly #fetchImpl: typeof fetch | undefined
  readonly #dnsLookup: DnsLookupFn | undefined
  readonly #now: (() => Date) | undefined

  constructor(options: DataFoundationAdapterOptions = {}) {
    this.repoRoot = resolve(options.repoRoot ?? resolveWorkspaceRepoRoot())
    this.dataDir = resolve(options.dataDir ?? join(this.repoRoot, 'data'))
    this.runtimeDataDir = resolve(options.runtimeDataDir ?? join(this.repoRoot, '.data'))
    this.#fetchImpl = options.fetchImpl
    this.#dnsLookup = options.dnsLookup
    this.#now = options.now

    const envSource = options.env ?? process.env
    const envAllowedRoots = (envSource.CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS ?? '')
      .split(delimiter)
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0)
    const rawAllowedRoots = [
      ...(options.allowedLocalRemoteRoots ?? []),
      ...envAllowedRoots,
    ]
    this.#allowedLocalRemoteRoots = rawAllowedRoots
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0 && !entry.includes('\0'))
      .map(entry => resolve(entry))
      .filter(resolvedPath => dirname(resolvedPath) !== resolvedPath)

    const catalogDatabasePath = options.catalogDatabasePath
      ?? join(this.runtimeDataDir, 'clinmesh-catalog.sqlite')
    const blobRootDir = options.blobRootDir ?? join(this.runtimeDataDir, 'blobs')
    const packsRootDir = options.packsRootDir ?? join(this.runtimeDataDir, 'packs')
    const remoteCredentialsPath = options.remoteCredentialsPath
      ?? join(this.runtimeDataDir, 'remote-credentials.json')
    const runtimeAssemblyPath = options.runtimeAssemblyPath
      ?? join(this.runtimeDataDir, 'runtime-assembly.json')
    this.#catalogDatabasePath = catalogDatabasePath
    this.#operationalDatabasePath = options.operationalDatabasePath !== undefined
      && options.operationalDatabasePath !== ':memory:'
      ? resolve(options.operationalDatabasePath)
      : undefined
    this.#remoteCredentialsPath = remoteCredentialsPath
    this.#runtimeAssemblyPath = runtimeAssemblyPath

    this.catalog = new DataCatalogStore({ databasePath: catalogDatabasePath })
    try {
      this.blobStore = new LocalFsBlobStore(blobRootDir)
      this.credentialStore = new RemoteCredentialStore({
        filePath: remoteCredentialsPath,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
      this.packManager = new DataPackManager({
        catalog: this.catalog,
        blobStore: this.blobStore,
        credentialStore: this.credentialStore,
        packsRootDir,
        adapterFactory: remote => this.createRemoteAdapter(remote),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      })
      this.assemblyStore = new RuntimeAssemblyStore({
        filePath: runtimeAssemblyPath,
        ...(options.now === undefined ? {} : { now: options.now }),
      })
    } catch (error) {
      this.catalog.close()
      throw error
    }
  }

  syncWorkspaceCatalog(): SyncWorkspaceDataCatalogResult {
    return syncWorkspaceDataCatalog({
      repoRoot: this.repoRoot,
      dataDir: this.dataDir,
      runtimeDataDir: this.runtimeDataDir,
      catalog: this.catalog,
    })
  }

  resolveInstalledPayloadDir(packId: string, version: string): string | undefined {
    const candidate = resolve(this.packManager.packsRootDir, packId, version, 'payload')
    return existsSync(candidate) ? candidate : undefined
  }

  resolveInstalledBundleDir(packId: string, version: string): string | undefined {
    const candidate = resolve(this.packManager.packsRootDir, packId, version, 'bundle')
    return existsSync(join(candidate, 'manifest.json')) ? candidate : undefined
  }

  readInstalledPackManifest(packId: string, version: string): ClinMeshPackManifest | undefined {
    const bundleDir = this.resolveInstalledBundleDir(packId, version)
    if (bundleDir === undefined) return undefined
    try {
      const raw = JSON.parse(readFileSync(join(bundleDir, 'manifest.json'), 'utf8')) as unknown
      const parsed = clinMeshPackManifestSchema.safeParse(raw)
      if (!parsed.success) return undefined
      if (parsed.data.packId !== packId || parsed.data.version !== version) return undefined
      return parsed.data
    } catch {
      return undefined
    }
  }

  resolveWorkspaceHospitalPackDir(packId: string): string | undefined {
    const candidate = resolve(this.dataDir, 'hospital-packs', packId)
    return existsSync(join(candidate, 'pack.json')) ? candidate : undefined
  }

  /**
   * Resolves the local source directory for a hospital configuration pack,
   * preferring the asset's recorded `storage.uri` (validated inside allowed
   * workspace/runtime roots) and verifying that `pack.json` matches the
   * requested `packId` and `version`.
   */
  resolveHospitalPackSourceDir(
    packId: string,
    version: string,
    storageUri?: string,
  ): string | undefined {
    const readPackIdentity = (dir: string): { packId: string; version: string } => {
      const raw = JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8')) as unknown
      return z.object({ packId: z.string(), version: z.string() }).parse(raw)
    }

    if (storageUri !== undefined && storageUri.trim().length > 0) {
      let localPath: string | undefined
      if (storageUri.startsWith('file://')) {
        localPath = fileURLToPath(storageUri)
      } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(storageUri)) {
        localPath = isAbsolute(storageUri)
          ? resolve(storageUri)
          : resolve(this.repoRoot, storageUri)
      }
      if (localPath !== undefined) {
        const candidateDir = basename(localPath) === 'pack.json' ? dirname(localPath) : localPath
        const containedDir = this.assertContainedPath(candidateDir, 'packDir')
        if (existsSync(join(containedDir, 'pack.json'))) {
          const identity = readPackIdentity(containedDir)
          if (identity.packId !== packId || identity.version !== version) {
            throw new Error(
              `HOSPITAL_PACK_IDENTITY_MISMATCH: pack.json at "${containedDir}" declares ${identity.packId}@${identity.version} instead of ${packId}@${version}`,
            )
          }
          return containedDir
        }
      }
    }

    const fallbackDir = this.resolveWorkspaceHospitalPackDir(packId)
    if (fallbackDir !== undefined) {
      const identity = readPackIdentity(fallbackDir)
      if (identity.packId === packId && identity.version === version) {
        return fallbackDir
      }
    }
    return undefined
  }

  /**
   * Ensures a caller-supplied directory path (`packDir`, `bundleDir`, or `outputDir`) stays
   * strictly within allowed workspace `data/` or runtime `.data/` base roots,
   * defending against path traversal and symlink escapes.
   */
  assertContainedPath(candidatePath: string, label: 'packDir' | 'bundleDir' | 'outputDir'): string {
    if (candidatePath.includes('\0')) {
      throw new Error(`INVALID_PATH: ${label} contains illegal NUL characters`)
    }
    const resolvedCandidate = isAbsolute(candidatePath)
      ? resolve(candidatePath)
      : resolve(this.runtimeDataDir, candidatePath)
    const normalizedCandidate = canonicalizePath(resolvedCandidate)

    const allowedRoots = [this.dataDir, this.runtimeDataDir, this.packManager.packsRootDir]
      .map(root => canonicalizePath(root))

    const isInsideAllowed = allowedRoots.some((root) => {
      if (normalizeForComparison(normalizedCandidate) === normalizeForComparison(root)) return true
      return isStrictDescendant(root, normalizedCandidate)
    })

    if (!isInsideAllowed) {
      throw new Error(
        `INVALID_PATH: ${label} must resolve within the allowed workspace data or runtime data directory`,
      )
    }
    return normalizedCandidate
  }

  #assertWritableDirectoryTarget(
    normalizedCandidate: string,
    label: 'outputDir' | 'local remote rootDir',
    extraProtectedPaths: readonly string[] = [],
  ): string {
    const lowerBase = basename(normalizedCandidate).toLowerCase()
    if (
      lowerBase.endsWith('.sqlite')
      || lowerBase.endsWith('.sqlite-wal')
      || lowerBase.endsWith('.sqlite-shm')
    ) {
      throw new Error(
        `INVALID_PATH: ${label} must not target a SQLite database file`,
      )
    }
    if (existsSync(normalizedCandidate) && !lstatSync(normalizedCandidate).isDirectory()) {
      throw new Error(
        `INVALID_PATH: ${label} must not target an existing regular file`,
      )
    }

    const protectedPaths = [
      this.dataDir,
      join(this.repoRoot, '.git'),
      this.packManager.packsRootDir,
      this.blobStore.rootDir,
      resolve(this.runtimeDataDir, 'lake'),
      this.#remoteCredentialsPath,
      this.#runtimeAssemblyPath,
      ...(this.#catalogDatabasePath === ':memory:' ? [] : [this.#catalogDatabasePath]),
      ...(this.#operationalDatabasePath === undefined ? [] : [this.#operationalDatabasePath]),
      ...extraProtectedPaths,
    ].map(pathEntry => canonicalizePath(pathEntry))

    for (const protectedPath of protectedPaths) {
      if (pathsOverlap(normalizedCandidate, protectedPath)) {
        throw new Error(
          `INVALID_PATH: ${label} must not overlap Zone 1 data/, .git/, protected runtime stores or state files (packs, blobs, lake, catalog, credentials, assembly, operational database), or pack source directories`,
        )
      }
    }

    return normalizedCandidate
  }

  /**
   * Ensures a caller-supplied writable export directory (`outputDir`) resolves
   * strictly to a non-root descendant of runtime `.data/` (NEVER equal to
   * `runtimeDataDir`, NEVER inside Zone 1 `data/`), and NEVER overlaps any
   * protected runtime store (`packs`, `blobs`, `lake`), runtime state/DB file, or source directory.
   */
  assertWritableExportDir(candidatePath: string, sourceDirs: readonly string[] = []): string {
    if (candidatePath.includes('\0')) {
      throw new Error('INVALID_PATH: outputDir contains illegal NUL characters')
    }
    const trimmed = candidatePath.trim()
    if (trimmed.length === 0) {
      throw new Error('INVALID_PATH: outputDir must not be blank')
    }
    if (!isAbsolute(trimmed)) {
      const normalizedRel = trimmed.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
      if (normalizedRel === 'data' || normalizedRel.startsWith('data/')) {
        throw new Error(
          'INVALID_PATH: outputDir must target a dedicated subdirectory under runtime .data/ and must never target Zone 1 data/',
        )
      }
    }

    const resolvedCandidate = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(this.runtimeDataDir, trimmed)
    if (dirname(resolvedCandidate) === resolvedCandidate) {
      throw new Error('INVALID_PATH: outputDir must not be a filesystem root')
    }

    const normalizedCandidate = canonicalizePath(resolvedCandidate)
    const canonicalRuntimeRoot = canonicalizePath(this.runtimeDataDir)
    if (!isStrictDescendant(canonicalRuntimeRoot, normalizedCandidate)) {
      throw new Error(
        'INVALID_PATH: outputDir must resolve to a dedicated subdirectory strictly inside runtime .data/ (never .data/ itself or Zone 1 data/)',
      )
    }

    return this.#assertWritableDirectoryTarget(normalizedCandidate, 'outputDir', sourceDirs)
  }

  /**
   * Ensures a caller-supplied `local` artifact remote `rootDir` resolves strictly
   * to either a dedicated writable subdirectory inside runtime `.data/` or an
   * explicitly operator-configured `CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS` directory,
   * and NEVER overlaps Zone 1 `data/`, repository source/git trees outside `.data/`,
   * or protected runtime stores/databases (`packs`, `blobs`, `lake`, `catalog`,
   * `credentials`, `assembly`, operational SQLite DB).
   */
  assertWritableLocalRemoteRootDir(candidatePath: string): string {
    if (candidatePath.includes('\0')) {
      throw new Error('INVALID_PATH: local remote rootDir contains illegal NUL characters')
    }
    const trimmed = candidatePath.trim()
    if (trimmed.length === 0) {
      throw new Error('INVALID_PATH: local remote rootDir must not be blank')
    }

    let resolvedCandidate: string
    if (!isAbsolute(trimmed)) {
      const normalizedRel = trimmed.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
      if (normalizedRel === 'data' || normalizedRel.startsWith('data/')) {
        throw new Error(
          'INVALID_PATH: local remote rootDir must not target Zone 1 data/',
        )
      }
      if (/^\.data\/*$/.test(normalizedRel)) {
        throw new Error(
          'INVALID_PATH: local remote rootDir must target a dedicated subdirectory under runtime .data/ (never .data/ itself)',
        )
      }
      resolvedCandidate = normalizedRel.startsWith('.data/')
        ? resolve(this.runtimeDataDir, normalizedRel.replace(/^\.data\/+/, ''))
        : resolve(this.runtimeDataDir, trimmed)
    } else {
      resolvedCandidate = resolve(trimmed)
    }

    if (dirname(resolvedCandidate) === resolvedCandidate) {
      throw new Error('INVALID_PATH: local remote rootDir must not be a filesystem root')
    }

    const normalizedCandidate = canonicalizePath(resolvedCandidate)
    const canonicalRuntimeRoot = canonicalizePath(this.runtimeDataDir)
    const canonicalRepoRoot = canonicalizePath(this.repoRoot)
    const inRuntimeSubdir = isStrictDescendant(canonicalRuntimeRoot, normalizedCandidate)

    const insideRepoOutsideRuntime = (
      normalizeForComparison(normalizedCandidate) === normalizeForComparison(canonicalRepoRoot)
      || isStrictDescendant(canonicalRepoRoot, normalizedCandidate)
    ) && !inRuntimeSubdir
    if (insideRepoOutsideRuntime) {
      throw new Error(
        'INVALID_PATH: local remote rootDir inside the repository must resolve strictly within a dedicated subdirectory under runtime .data/',
      )
    }

    const inAllowedExternalRoot = !inRuntimeSubdir && this.#allowedLocalRemoteRoots.some((allowedRoot) => {
      try {
        const canonicalAllowed = canonicalizePath(allowedRoot)
        if (dirname(canonicalAllowed) === canonicalAllowed) return false
        return (
          normalizeForComparison(normalizedCandidate) === normalizeForComparison(canonicalAllowed)
          || isStrictDescendant(canonicalAllowed, normalizedCandidate)
        )
      } catch {
        // Ignore unmounted/dangling allowlist entries so they cannot break valid `.data/` or other mounted NAS roots.
        return false
      }
    })

    if (!inRuntimeSubdir && !inAllowedExternalRoot) {
      throw new Error(
        'INVALID_PATH: local remote rootDir must resolve to a dedicated subdirectory strictly inside runtime .data/ (or an explicitly configured CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS directory)',
      )
    }

    return this.#assertWritableDirectoryTarget(normalizedCandidate, 'local remote rootDir')
  }

  async createRemoteAdapter(remote: ArtifactRemoteConfig): Promise<ArtifactDistributionPort> {
    const validatedRemote: ArtifactRemoteConfig = remote.kind === 'local'
      ? {
          ...remote,
          rootDir: this.assertWritableLocalRemoteRootDir(remote.rootDir),
        }
      : remote
    return createArtifactDistributionAdapter(validatedRemote, {
      credentialStore: this.credentialStore,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl }),
    })
  }

  async withTemporaryPackBundle<T>(
    input: {
      readonly sourceDir: string
      readonly packId: string
      readonly version: string
      readonly assetManifest: ClinMeshAssetManifest
    },
    run: (bundleDir: string) => Promise<T>,
  ): Promise<T> {
    const stagingDir = resolve(
      this.packManager.packsRootDir,
      '.push-staging',
      `${input.packId}-${input.version}-${randomUUID()}`,
    )
    await mkdir(stagingDir, { recursive: true })
    try {
      await packDirectoryToBundle({
        sourceDir: input.sourceDir,
        outputDir: stagingDir,
        packId: input.packId,
        version: input.version,
        packKind: input.assetManifest.packKind,
        assetManifest: input.assetManifest,
        mediaBlobStore: this.blobStore,
      })
      return await run(stagingDir)
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async exportSourceDirAsBundle(input: {
    readonly sourceDir: string
    readonly outputDir: string
    readonly packId: string
    readonly version: string
    readonly assetManifest: ClinMeshAssetManifest
  }) {
    const safeOutputDir = this.assertWritableExportDir(input.outputDir, [input.sourceDir])
    await rm(safeOutputDir, { recursive: true, force: true })
    await mkdir(safeOutputDir, { recursive: true })
    return packDirectoryToBundle({
      sourceDir: input.sourceDir,
      outputDir: safeOutputDir,
      packId: input.packId,
      version: input.version,
      packKind: input.assetManifest.packKind,
      assetManifest: input.assetManifest,
      mediaBlobStore: this.blobStore,
    })
  }

  getAllowedLocalSourceRoots(): readonly string[] {
    return [
      this.runtimeDataDir,
      this.dataDir,
      this.blobStore.rootDir,
      ...this.#allowedLocalRemoteRoots,
    ]
  }

  getProtectedSourcePaths(): readonly string[] {
    return [
      this.#remoteCredentialsPath,
      this.#runtimeAssemblyPath,
      ...(this.#catalogDatabasePath === ':memory:' ? [] : [this.#catalogDatabasePath]),
      ...(this.#operationalDatabasePath === undefined ? [] : [this.#operationalDatabasePath]),
    ]
  }

  createDataSourceConnector(enforcementMode?: PolicyEnforcementMode): DataSourceConnector {
    return new DataSourceConnector({
      blobStore: this.blobStore,
      catalog: this.catalog,
      allowedLocalRoots: this.getAllowedLocalSourceRoots(),
      protectedPaths: this.getProtectedSourcePaths(),
      credentialStore: this.credentialStore,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl }),
      ...(this.#dnsLookup === undefined ? {} : { dnsLookup: this.#dnsLookup }),
      ...(enforcementMode === undefined ? {} : { enforcementMode }),
      ...(this.#now === undefined ? {} : { now: this.#now }),
    })
  }

  resolveAssetFileForProfiling(asset: CatalogAssetRecord): {
    readonly filePath: string
    readonly allowedLocalRoots: readonly string[]
    readonly format?: ProfileableDatasetFormat
  } {
    const uri = asset.manifest.storage.uri.trim()
    const formatParsed = profileableDatasetFormatSchema.safeParse(asset.manifest.storage.format.toLowerCase())
    const format = formatParsed.success ? formatParsed.data : undefined

    if (uri.startsWith('blob://')) {
      const blobKey = assertSafeStorageKey(uri.slice('blob://'.length))
      const filePath = resolve(this.blobStore.rootDir, ...blobKey.split('/'))
      return {
        filePath,
        allowedLocalRoots: [this.blobStore.rootDir],
        ...(format === undefined ? {} : { format }),
      }
    }

    if (uri.startsWith('file://')) {
      return {
        filePath: fileURLToPath(uri),
        allowedLocalRoots: this.getAllowedLocalSourceRoots(),
        ...(format === undefined ? {} : { format }),
      }
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) {
      throw new DataProfilerError(
        'PROFILE_UNSUPPORTED_FORMAT',
        `Asset "${asset.assetId}@${asset.version}" uses non-local storage URI "${uri}" and must be synced to BlobStore before profiling`,
      )
    }

    const repoCandidate = isAbsolute(uri) ? resolve(uri) : resolve(this.repoRoot, uri)
    const filePath = !isAbsolute(uri) && !existsSync(repoCandidate)
      ? resolve(this.runtimeDataDir, uri)
      : repoCandidate

    return {
      filePath,
      allowedLocalRoots: this.getAllowedLocalSourceRoots(),
      ...(format === undefined ? {} : { format }),
    }
  }

  async profileAssetFile(input: {
    readonly assetId: string
    readonly version: string
    readonly filePath: string
    readonly allowedLocalRoots: readonly string[]
    readonly format?: ProfileableDatasetFormat
    readonly sha256?: string
    readonly forceRefresh?: boolean
  }): Promise<DatasetProfileReport> {
    return profileDatasetFile({
      assetId: input.assetId,
      version: input.version,
      filePath: input.filePath,
      allowedLocalRoots: input.allowedLocalRoots,
      protectedPaths: this.getProtectedSourcePaths(),
      ...(input.format === undefined ? {} : { format: input.format }),
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      catalog: this.catalog,
      ...(input.forceRefresh === undefined ? {} : { forceRefresh: input.forceRefresh }),
      ...(this.#now === undefined ? {} : { now: this.#now }),
    })
  }

  close(): void {
    this.catalog.close()
  }
}
