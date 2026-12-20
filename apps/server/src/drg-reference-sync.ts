import { fetchLockedArtifact } from './infrastructure/reference-data/source-connectivity.ts'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { extract } from 'tar'
import { z } from 'zod'
import { offlineReferenceLockSchema, type OfflineReferenceInventory } from '@clinmesh/contracts/reference-data'
import { readServerEnvironment } from './config.ts'
import {
  inspectOfflineInventory,
  listOfflineInventories,
  matchesLockedOfflineInventory,
  publishOfflineInventory,
  verifyCompactPhysicalInventory,
} from './infrastructure/reference-data/offline-reference-inventory.ts'
import { applyReferenceMigrations, openReferenceDatabase } from './infrastructure/sqlite/reference-database.ts'
import { openCompactStorage, safeArtifactPath } from './infrastructure/reference-data/drg-compact-storage.ts'

const defaultRepositoryRoot = resolve(import.meta.dirname, '../../..')
const defaultLockPath = resolve(defaultRepositoryRoot, 'data/manifests/drg-offline.lock.json')
const defaultDistributionPath = resolve(defaultRepositoryRoot, 'data/manifests/drg-distribution.lock.json')

const distributionSchema = z.object({
  schemaVersion: z.literal(1), inventoryId: z.string().min(1),
  offlineLockSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifact: z.object({
    url: z.url().refine(value => {
      const url = new URL(value)
      return !url.username && !url.password && (url.protocol === 'https:'
        || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
    }, 'Reference distribution requires HTTPS'),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().positive().max(2_000_000_000),
    unpackedSizeBytes: z.number().int().positive().max(4_000_000_000), fileCount: z.number().int().positive().max(100_000),
  }).strict(),
}).strict()

export interface DrgReferenceSyncOptions {
  allowOffline?: boolean
  databasePath: string
  repositoryRoot?: string
  installDirectory?: string
  lockPath?: string
  distributionPath?: string
  checkOnly?: boolean
  fullVerify?: boolean
  onProgress?: (line: string) => void
}

export interface DrgReferenceSyncResult {
  inventoryId: string
  source: 'local' | 'installed' | 'download'
  created: boolean
  inputRoot: string
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

/** 跨全部页只读核验每条现存登记的精简格式与 contentHash（不可短路），再返回是否存在匹配记录。 */
function verifyAndFindRegisteredInventory(
  databasePath: string,
  match: (item: OfflineReferenceInventory) => boolean,
): boolean {
  if (!existsSync(databasePath)) return false
  const database = openReferenceDatabase({ databasePath, readonly: true, busyTimeoutMs: 5_000 })
  try {
    if (database.driver.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'reference_offline_inventory'").get() === undefined) {
      return false
    }
    let matched = false
    let page = 1
    while (true) {
      const result = listOfflineInventories(database, { page, pageSize: 50 })
      matched ||= result.items.some(match)
      if (page * result.pageSize >= result.total) break
      page += 1
    }
    return matched
  } catch (error) {
    throw new Error('DRG 离线登记校验失败；请按 docs/guides/deployment.md#旧格式-drg-登记的局部恢复 核对，未确认替代关系前不要清理旧登记', { cause: error })
  } finally {
    database.close()
  }
}

async function publish(options: DrgReferenceSyncOptions, inventory: OfflineReferenceInventory, inputRoot: string, source: DrgReferenceSyncResult['source']) {
  let temporary: string | undefined
  try {
    if (
      !options.checkOnly
      && verifyAndFindRegisteredInventory(
        options.databasePath,
        item => item.inventoryId === inventory.inventoryId && item.contentHash === inventory.contentHash,
      )
    ) {
      return { inventoryId: inventory.inventoryId, source, created: false, inputRoot }
    }
    if (options.checkOnly) temporary = await mkdtemp(join(tmpdir(), 'clinmesh-drg-check-'))
    const databasePath = temporary === undefined ? options.databasePath : join(temporary, 'reference.sqlite')
    await mkdir(dirname(resolve(databasePath)), { recursive: true })
    const writable = openReferenceDatabase({ databasePath, busyTimeoutMs: 5_000 })
    try {
      applyReferenceMigrations(writable)
      const result = publishOfflineInventory(writable, inventory)
      return { inventoryId: inventory.inventoryId, source, created: result.created, inputRoot }
    } finally { writable.close() }
  } finally {
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true })
  }
}

async function download(artifact: z.infer<typeof distributionSchema>['artifact'], path: string, allowOffline: boolean): Promise<void> {
  const response = await fetchLockedArtifact(artifact.url, allowOffline)
  if (!response.ok || response.body === null) throw new Error(`DRG reference download failed: HTTP ${response.status}`)
  const digest = createHash('sha256')
  let bytes = 0
  const checked = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length
    if (bytes > artifact.sizeBytes) { callback(new Error('DRG archive exceeds its pinned size')); return }
    digest.update(chunk)
    callback(null, chunk)
  } })
  const body = response.body
  const chunks = async function* () {
    const reader = body.getReader()
    try {
      while (true) {
        const result = await reader.read()
        if (result.done) return
        yield result.value
      }
    } finally { reader.releaseLock() }
  }
  await pipeline(Readable.from(chunks()), checked, createWriteStream(path, { flags: 'wx' }))
  if (bytes !== artifact.sizeBytes || digest.digest('hex') !== artifact.sha256) {
    throw new Error('DRG archive size or SHA-256 does not match its lock')
  }
}

export async function runDrgReferenceSync(options: DrgReferenceSyncOptions): Promise<DrgReferenceSyncResult> {
  const lockPath = resolve(options.lockPath ?? defaultLockPath)
  const lockBytes = await readFile(lockPath)
  const lock = offlineReferenceLockSchema.parse(JSON.parse(lockBytes.toString('utf8')))
  const lockHash = hash(JSON.stringify(lock))
  if (lock.packages.some(item => !safeArtifactPath(item.root))) throw new Error('DRG package root must be a contained relative path')
  if (!safeArtifactPath(lock.storage.manifest.path)) throw new Error('DRG storage index must be a contained relative path')
  const repositoryRoot = resolve(options.repositoryRoot ?? defaultRepositoryRoot)
  const installDirectory = resolve(options.installDirectory ?? join(dirname(resolve(options.databasePath)), 'drg-reference'))
  const installedRoot = join(installDirectory, lockHash)
  const canReuseRegisteredInventory = options.checkOnly !== true
    && options.fullVerify !== true
    && verifyAndFindRegisteredInventory(options.databasePath, item => matchesLockedOfflineInventory(item, lock))
  for (const [source, inputRoot] of [['local', repositoryRoot], ['installed', installedRoot]] as const) {
    const reuseMessage = `DRG 资料完整，复用${source === 'local' ? '本地' : '已安装'}资料：${lock.inventoryId}`
    if (canReuseRegisteredInventory) {
      try { await verifyCompactPhysicalInventory(lock, inputRoot) }
      catch { continue }
      options.onProgress?.(reuseMessage)
      return { inventoryId: lock.inventoryId, source, created: false, inputRoot }
    }
    let inventory: OfflineReferenceInventory
    try { inventory = await inspectOfflineInventory(lockPath, inputRoot) }
    catch { continue }
    options.onProgress?.(reuseMessage)
    return publish(options, inventory, inputRoot, source)
  }

  const distribution = distributionSchema.parse(JSON.parse(await readFile(options.distributionPath ?? defaultDistributionPath, 'utf8')))
  if (distribution.offlineLockSha256 !== lockHash || distribution.inventoryId !== lock.inventoryId) {
    throw new Error('DRG distribution does not match the offline inventory lock')
  }
  const stagingParent = options.checkOnly ? tmpdir() : installDirectory
  await mkdir(stagingParent, { recursive: true })
  const staging = await mkdtemp(join(stagingParent, '.clinmesh-drg-'))
  const extracted = join(staging, 'files')
  const backup = join(staging, 'previous')
  let replaced = false
  let installed = false
  let cleanupStaging = true
  try {
    const archivePath = join(staging, 'reference.tar.gz')
    options.onProgress?.(`下载固定 DRG 资料包：${lock.inventoryId} (${(distribution.artifact.sizeBytes / 1_000_000).toFixed(1)} MB)`)
    await download(distribution.artifact, archivePath, options.allowOffline === true)
    await mkdir(extracted)
    const paths = new Set<string>()
    let bytes = 0
    let extractionError: Error | undefined
    await extract({ cwd: extracted, file: archivePath, strict: true, noMtime: true, filter: (path, entry) => {
      if (extractionError !== undefined) return false
      const inPackage = lock.packages.some(item => path.startsWith(`${item.root}/`))
      const inStorage = path.startsWith(`${dirname(lock.storage.manifest.path).replaceAll('\\', '/')}/`)
      if (!('type' in entry) || entry.type !== 'File' || !safeArtifactPath(path) || (!inPackage && !inStorage) || paths.has(path)) {
        extractionError = new Error('DRG archive contains an unsafe, duplicate or unexpected entry')
        return false
      }
      paths.add(path)
      bytes += entry.size
      if (paths.size > distribution.artifact.fileCount || bytes > distribution.artifact.unpackedSizeBytes) {
        extractionError = new Error('DRG archive exceeds its pinned extraction limits')
        return false
      }
      return true
    } })
    if (extractionError !== undefined) throw extractionError
    if (paths.size !== distribution.artifact.fileCount || bytes !== distribution.artifact.unpackedSizeBytes) throw new Error('DRG archive is incomplete')
    const storage = await openCompactStorage(lock, extracted)
    const expected = new Set([lock.storage.manifest.path, ...Object.keys(storage.index.objects)])
    if (expected.size !== paths.size || [...paths].some(path => !expected.has(path))) throw new Error('DRG archive contains unlisted physical files')
    const inventory = await inspectOfflineInventory(lockPath, extracted)
    if (options.checkOnly) return await publish(options, inventory, extracted, 'download')
    let previousExists = false
    try { await lstat(installedRoot); previousExists = true }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    if (previousExists) { await rename(installedRoot, backup); replaced = true }
    await rename(extracted, installedRoot)
    installed = true
    const result = await publish(options, inventory, installedRoot, 'download')
    options.onProgress?.(`DRG 资料准备完成：${result.inventoryId}`)
    return result
  } catch (error) {
    try {
      if (installed) await rm(installedRoot, { recursive: true, force: true })
      if (replaced) await rename(backup, installedRoot)
    } catch (recoveryError) {
      cleanupStaging = false
      throw new Error(`DRG recovery failed; ${replaced ? `backup preserved at ${backup}` : `staging preserved at ${staging}`}`, {
        cause: new AggregateError([error, recoveryError]),
      })
    }
    throw error
  } finally {
    if (cleanupStaging) await rm(staging, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    database: { type: 'string' }, 'install-directory': { type: 'string' },
    manifest: { type: 'string' }, distribution: { type: 'string' },
    'input-root': { type: 'string' }, check: { type: 'boolean', default: false },
    'full-verify': { type: 'boolean', default: false },
  } })
  const environment = readServerEnvironment(process.env)
  const databasePath = values.database ?? environment.CLINMESH_REFERENCE_DATABASE_PATH
  if (databasePath === undefined) {
    process.stderr.write('未配置参考数据库，保留合成 fixture 模式，跳过 DRG 准备。维护时请指定 --database。\n')
    return
  }
  const result = await runDrgReferenceSync({
    databasePath,
    ...(values['install-directory'] === undefined ? {} : { installDirectory: values['install-directory'] }),
    ...(values.manifest === undefined ? {} : { lockPath: values.manifest }),
    ...(values.distribution === undefined ? {} : { distributionPath: values.distribution }),
    ...(values['input-root'] === undefined ? {} : { repositoryRoot: values['input-root'] }),
    checkOnly: values.check, fullVerify: values['full-verify'], onProgress: line => process.stderr.write(`${line}\n`),
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

if (process.argv[1] !== undefined && /^drg-reference-sync\.(ts|js)$/.test(basename(process.argv[1]))
  && resolve(process.argv[1]) === resolve(import.meta.filename)) await main()
