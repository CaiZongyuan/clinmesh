import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ArtifactRemoteConfig, ClinMeshAssetManifest } from '@clinmesh/contracts/data-foundation'
import { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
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
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { RuntimeAssemblyStore } from '../../../kernel/index.ts'

export { RemoteVisibilityViolationError, redactCredential }
export type { RedactedRemoteCredential, RemoteCredential }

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
  readonly blobRootDir?: string
  readonly packsRootDir?: string
  readonly remoteCredentialsPath?: string
  readonly runtimeAssemblyPath?: string
  readonly repoRoot?: string
  readonly dataDir?: string
  readonly runtimeDataDir?: string
  readonly fetchImpl?: typeof fetch
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => Date
}

function canonicalizePath(targetPath: string): string {
  const absolutePath = resolve(targetPath)
  const tailSegments: string[] = []
  let cursor = absolutePath
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) return absolutePath
    tailSegments.unshift(basename(cursor))
    cursor = parent
  }
  const realBase = realpathSync(cursor)
  return tailSegments.length === 0 ? realBase : join(realBase, ...tailSegments)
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
  readonly #fetchImpl: typeof fetch | undefined

  constructor(options: DataFoundationAdapterOptions = {}) {
    this.repoRoot = resolve(options.repoRoot ?? resolveWorkspaceRepoRoot())
    this.dataDir = resolve(options.dataDir ?? join(this.repoRoot, 'data'))
    this.runtimeDataDir = resolve(options.runtimeDataDir ?? join(this.repoRoot, '.data'))
    this.#fetchImpl = options.fetchImpl

    const catalogDatabasePath = options.catalogDatabasePath
      ?? join(this.runtimeDataDir, 'clinmesh-catalog.sqlite')
    const blobRootDir = options.blobRootDir ?? join(this.runtimeDataDir, 'blobs')
    const packsRootDir = options.packsRootDir ?? join(this.runtimeDataDir, 'packs')
    const remoteCredentialsPath = options.remoteCredentialsPath
      ?? join(this.runtimeDataDir, 'remote-credentials.json')
    const runtimeAssemblyPath = options.runtimeAssemblyPath
      ?? join(this.runtimeDataDir, 'runtime-assembly.json')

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
   * Ensures a caller-supplied directory path (`packDir` or `bundleDir`) stays
   * strictly within allowed workspace `data/` or runtime `.data/` base roots,
   * defending against path traversal and symlink escapes.
   */
  assertContainedPath(candidatePath: string, label: 'packDir' | 'bundleDir'): string {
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
      if (normalizedCandidate === root) return true
      const rel = relative(root, normalizedCandidate)
      return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
    })

    if (!isInsideAllowed) {
      throw new Error(
        `INVALID_PATH: ${label} must resolve within the allowed workspace data or runtime data directory`,
      )
    }
    return normalizedCandidate
  }

  async createRemoteAdapter(remote: ArtifactRemoteConfig): Promise<ArtifactDistributionPort> {
    return createArtifactDistributionAdapter(remote, {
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

  close(): void {
    this.catalog.close()
  }
}
