import { RemoteVisibilityViolationError } from '@clinmesh/data-foundation/distribution'
import type { DiscoveredPackRecord, InstalledPackRecord } from '@clinmesh/data-foundation/packs'
import { z } from 'zod'
import type { DeploymentPolicyGuard } from '../../../kernel/index.ts'
import {
  DataGovernanceError,
  type DataGovernancePort,
  type RedactedRemoteView,
  type RemoteDistributionHostSupport,
  type RemoteDistributionPort,
  type RemotePullRequest,
  type RemotePushRequest,
  type RemoteTestResult,
  type RemoteUpsertRequest,
} from '../../data-governance/index.ts'
import type { HospitalCatalogPort } from '../../hospital-catalog/ports.ts'
import {
  assertRemoteDistributionPullAllowed,
  assertRemoteDistributionPushAllowed,
} from './remote-distribution-egress.ts'

function mapRemoteError(error: unknown): DataGovernanceError | undefined {
  if (error instanceof DataGovernanceError) return error
  if (error instanceof z.ZodError) {
    return new DataGovernanceError(
      'INVALID_INPUT',
      error.issues[0]?.message ?? 'The request input failed schema validation',
      400,
    )
  }
  if (error instanceof RemoteVisibilityViolationError) {
    return new DataGovernanceError(error.code, error.message, 403, {
      assetId: error.assetId,
      remoteId: error.remoteId,
      reasons: [...error.reasons],
    })
  }
  if (error instanceof Error) {
    const message = error.message
    const colonIndex = message.indexOf(':')
    if (colonIndex > 0) {
      const prefix = message.slice(0, colonIndex)
      if (
        prefix === 'INVALID_PATH'
        || prefix === 'PACK_SYMLINK_FORBIDDEN'
        || prefix === 'PATH_TRAVERSAL_BLOCKED'
        || prefix === 'HOSPITAL_PACK_UNSAFE_SUBFILE'
        || prefix === 'MISSING_REMOTE_CREDENTIALS'
        || prefix === 'INVALID_REMOTE_CREDENTIAL'
      ) {
        return new DataGovernanceError(prefix, message, 400)
      }
      if (prefix === 'REMOTE_NOT_FOUND' || prefix === 'HOSPITAL_PACK_NOT_FOUND') {
        return new DataGovernanceError(prefix, message, 404)
      }
      if (
        prefix === 'PACK_KIND_MISMATCH'
        || prefix === 'PACK_TAMPER_DETECTED'
        || prefix === 'PACK_IDENTITY_MISMATCH'
        || prefix === 'PACK_IMMUTABLE_VERSION_CONFLICT'
      ) {
        return new DataGovernanceError(prefix, message, 409)
      }
    }
  }
  return undefined
}

function rethrowMappedRemoteError(error: unknown): never {
  const mapped = mapRemoteError(error)
  if (mapped !== undefined) throw mapped
  throw error
}

function sanitizeRemoteTestError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message
    if (message.startsWith('INVALID_PATH:')) {
      return 'Local remote rootDir is outside allowed directories or targets a protected path'
    }
    if (message.startsWith('MISSING_REMOTE_CREDENTIALS:') || message.startsWith('INVALID_REMOTE_CREDENTIAL:')) {
      return 'Missing or invalid remote credentials'
    }
    if (message.startsWith('REMOTE_VISIBILITY_VIOLATION:')) {
      return 'Remote visibility policy rejected operation'
    }
    if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
      const code = (error as { code: string }).code
      if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
        return 'Remote storage location is unavailable or inaccessible'
      }
    }
  }
  return 'Remote connectivity test failed'
}

export interface RemoteDistributionServiceOptions {
  readonly dataGovernance: DataGovernancePort
  readonly hospitalCatalog: HospitalCatalogPort
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
}

export class RemoteDistributionService implements RemoteDistributionPort {
  readonly #dataGovernance: DataGovernancePort
  readonly #hospitalCatalog: HospitalCatalogPort
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined

  constructor(options: RemoteDistributionServiceOptions) {
    this.#dataGovernance = options.dataGovernance
    this.#hospitalCatalog = options.hospitalCatalog
    this.#deploymentPolicy = options.deploymentPolicy
  }

  #requireRemoteHost(): RemoteDistributionHostSupport {
    const host = this.#dataGovernance.remoteHost
    if (host === undefined) {
      throw new DataGovernanceError(
        'REMOTE_HOST_UNAVAILABLE',
        'Data governance remote host support is unavailable',
        503,
      )
    }
    return host
  }

  async listRemotes(): Promise<RedactedRemoteView[]> {
    const host = this.#requireRemoteHost()
    const remotes = this.#dataGovernance.catalog.listRemotes()
    const results: RedactedRemoteView[] = []
    for (const remote of remotes) {
      const credential = remote.kind === 's3' || remote.kind === 'huggingface'
        ? await host.credentialStore.get(remote.id, remote.kind)
        : undefined
      results.push({
        remote,
        hasCredentials: credential !== undefined,
        ...(credential === undefined ? {} : { redactedCredentials: host.redactCredential(credential) }),
      })
    }
    return results
  }

  async upsertRemote(input: RemoteUpsertRequest): Promise<RedactedRemoteView> {
    if (input.credentials !== undefined && input.remote.kind !== input.credentials.kind) {
      throw new DataGovernanceError(
        'REMOTE_CREDENTIAL_KIND_MISMATCH',
        `Credential kind "${input.credentials.kind}" does not match remote kind "${input.remote.kind}"`,
        400,
      )
    }
    const host = this.#requireRemoteHost()
    try {
      const remoteToSave = input.remote.kind === 'local'
        ? {
            ...input.remote,
            rootDir: host.assertWritableLocalRemoteRootDir(input.remote.rootDir),
          }
        : input.remote
      const previousRemote = this.#dataGovernance.catalog.getRemote(remoteToSave.id)
      const saved = this.#dataGovernance.catalog.upsertRemote(remoteToSave)
      if (input.credentials !== undefined) {
        try {
          await host.credentialStore.set(saved.id, input.credentials)
        } catch (credError) {
          if (previousRemote === undefined) {
            this.#dataGovernance.catalog.deleteRemote(saved.id)
          } else {
            this.#dataGovernance.catalog.upsertRemote(previousRemote)
          }
          throw credError
        }
      }
      const credential = saved.kind === 's3' || saved.kind === 'huggingface'
        ? await host.credentialStore.get(saved.id, saved.kind)
        : undefined
      return {
        remote: saved,
        hasCredentials: credential !== undefined,
        ...(credential === undefined ? {} : { redactedCredentials: host.redactCredential(credential) }),
      }
    } catch (error) {
      rethrowMappedRemoteError(error)
    }
  }

  async deleteRemote(remoteId: string): Promise<{ readonly deleted: boolean; readonly remoteId: string }> {
    const host = this.#requireRemoteHost()
    const deletedRemote = this.#dataGovernance.catalog.deleteRemote(remoteId)
    const deletedCred = await host.credentialStore.delete(remoteId)
    return {
      deleted: deletedRemote || deletedCred,
      remoteId,
    }
  }

  async testRemote(remoteId: string): Promise<RemoteTestResult> {
    const host = this.#requireRemoteHost()
    const remote = this.#dataGovernance.catalog.getRemote(remoteId)
    if (remote === undefined) {
      throw new DataGovernanceError('REMOTE_NOT_FOUND', `Remote "${remoteId}" was not found`, 404)
    }
    const startedAt = Date.now()
    try {
      const adapter = await host.createRemoteAdapter(remote)
      const packs = await adapter.listPacks()
      return {
        ok: true,
        remoteId: remote.id,
        kind: remote.kind,
        visibility: remote.visibility,
        packCount: packs.length,
        latencyMs: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      return {
        ok: false,
        remoteId: remote.id,
        kind: remote.kind,
        visibility: remote.visibility,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: sanitizeRemoteTestError(error),
      }
    }
  }

  async listRemotePacks(remoteId: string): Promise<DiscoveredPackRecord[]> {
    try {
      return await this.#dataGovernance.packManager.discoverPacks(remoteId)
    } catch (error) {
      rethrowMappedRemoteError(error)
    }
  }

  async pushPack(remoteId: string, input: RemotePushRequest) {
    assertRemoteDistributionPushAllowed({
      remoteId,
      packId: input.packId,
      version: input.version,
      bundleDir: input.bundleDir,
    }, this.#deploymentPolicy)
    const host = this.#requireRemoteHost()
    try {
      if (input.bundleDir !== undefined) {
        const containedBundleDir = host.assertContainedPath(input.bundleDir, 'bundleDir')
        const published = await this.#dataGovernance.packManager.publishToRemote({
          remoteId,
          bundleDir: containedBundleDir,
        })
        return {
          remoteId,
          packId: published.manifest.packId,
          version: published.manifest.version,
          packKind: published.manifest.packKind,
          assetId: published.assetRecord.assetId,
        }
      }

      const packId = input.packId!
      const version = input.version!
      const installedBundle = host.resolveInstalledBundleDir(packId, version)
      if (installedBundle !== undefined) {
        const published = await this.#dataGovernance.packManager.publishToRemote({
          remoteId,
          bundleDir: installedBundle,
        })
        return {
          remoteId,
          packId: published.manifest.packId,
          version: published.manifest.version,
          packKind: published.manifest.packKind,
          assetId: published.assetRecord.assetId,
        }
      }

      const assetRecord = this.#dataGovernance.catalog.getAsset(packId, version)
      if (assetRecord !== undefined && assetRecord.manifest.packKind === 'hospital-config-pack') {
        const sourceDir = host.resolveHospitalPackSourceDir(
          packId,
          version,
          assetRecord.manifest.storage.uri,
        )
        if (sourceDir !== undefined) {
          const published = await host.withTemporaryPackBundle(
            {
              sourceDir,
              packId,
              version,
              assetManifest: assetRecord.manifest,
            },
            bundleDir => this.#dataGovernance.packManager.publishToRemote({ remoteId, bundleDir }),
          )
          return {
            remoteId,
            packId: published.manifest.packId,
            version: published.manifest.version,
            packKind: published.manifest.packKind,
            assetId: published.assetRecord.assetId,
          }
        }
      }

      throw new DataGovernanceError(
        'PACK_NOT_FOUND',
        `Pack ${packId}@${version} was not found locally for pushing`,
        404,
      )
    } catch (error) {
      rethrowMappedRemoteError(error)
    }
  }

  async pullPack(remoteId: string, input: RemotePullRequest): Promise<InstalledPackRecord> {
    assertRemoteDistributionPullAllowed({
      remoteId,
      packId: input.packId,
      version: input.version,
      downloadMedia: input.downloadMedia,
    }, this.#deploymentPolicy)
    try {
      const installed = await this.#dataGovernance.packManager.installFromRemote({
        remoteId,
        packId: input.packId,
        version: input.version,
        ...(input.downloadMedia === undefined ? {} : { downloadMedia: input.downloadMedia }),
      })
      if (installed.packKind === 'hospital-config-pack') {
        this.#hospitalCatalog.getCompiledPack(installed.packId, installed.version)
      }
      return installed
    } catch (error) {
      rethrowMappedRemoteError(error)
    }
  }
}
