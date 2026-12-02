import {
  BaseVFS,
  ContentType,
  FileStat,
  FileType,
  MountMode,
  type PathSpec,
  type Policy,
  type VfsContext,
  eisdir,
  enoent,
  enotdir,
} from '@struktoai/mirage-core'
import {
  type CLI,
  SessionProfile,
  Workspace,
} from '@struktoai/mirage-node'

const TEXT_ENCODER = new TextEncoder()

/**
 * The 6 canonical read-only virtual filesystem mounts projected inside every
 * ClinMesh Mirage workspace.
 */
export const CLINMESH_MIRAGE_MOUNTS = [
  '/data/catalog',
  '/data/reference',
  '/data/guidelines',
  '/data/lakehouse',
  '/data/cases',
  '/clinical/read-view',
] as const

export type ClinMeshMirageMountPath = (typeof CLINMESH_MIRAGE_MOUNTS)[number]

/**
 * Mirage `SessionProfile.paths.hide` patterns enforcing hard `Case Truth`,
 * `Hidden Fact`, and `Secrets` isolation across `ls`, `find`, `grep`, `cat`,
 * `stat`, and `ws.vfs.read` (`ENOENT`).
 *
 * Mirage's `SessionProfile` requires every entry to be either an absolute path
 * pattern (starting with `/`) or a slashless component name glob (e.g. `*foo*`).
 */
export const CLINMESH_MIRAGE_HIDE_PATTERNS = [
  '/**/truth',
  '/**/truth/**',
  '/**/truth.json',
  '*case-truth*',
  '*case_truth*',
  '*synthetic_case_truth*',
  '*hidden-fact*',
  '*hidden_fact*',
  '/**/hidden',
  '/**/hidden/**',
  '*raw_source_json*',
  '/**/secrets',
  '/**/secrets/**',
  '.secrets*',
  '/**/secrets.json',
] as const

const FORBIDDEN_EXACT_SEGMENTS = new Set([
  'truth',
  'truth.json',
  'hidden',
  'secrets',
  'secrets.json',
  '.secrets',
])

const FORBIDDEN_SEGMENT_SUBSTRINGS = [
  'case-truth',
  'case_truth',
  'casetruth',
  'synthetic_case_truth',
  'synthetic-case-truth',
  'hidden-fact',
  'hidden_fact',
  'hiddenfact',
  'unrevealed-fact',
  'unrevealed_fact',
  'raw_source_json',
  'raw-source-json',
  '.secrets',
] as const

/**
 * Normalized field keys scrubbed recursively during read-only VFS projection so
 * Case Truth, Hidden Facts, raw source JSON, and unredacted secrets can never
 * appear in projected virtual files.
 */
export const FORBIDDEN_PROJECTION_FIELD_NAMES = new Set([
  'truth',
  'casetruth',
  'syntheticcasetruth',
  'hiddenfact',
  'hiddenfacts',
  'unrevealedfact',
  'unrevealedfacts',
  'rawsourcejson',
  'secret',
  'secrets',
  'secretaccesskey',
  'accesskeyid',
  'sessiontoken',
  'apikey',
  'password',
  'privatekey',
  'token',
  'authorization',
  'cookie',
])

const MUTATING_VFS_OPS = new Set([
  'write',
  'unlink',
  'mkdir',
  'rmdir',
  'rmR',
  'rm_r',
  'rename',
  'setattr',
  'truncate',
  'append',
  'pwrite',
  'create',
  'copy',
  'dirCopy',
  'dir_copy',
])

function normalizeFieldKey(key: string): string {
  return key.toLowerCase().replaceAll(/[^a-z0-9]/g, '')
}

/**
 * Recursively strips Case Truth, Hidden Facts, raw source payloads, and
 * sensitive credential fields from any JSON-serializable structure prior to
 * VFS projection.
 */
export function scrubHiddenFields<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => scrubHiddenFields(item)) as unknown as T
  }
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue
    if (FORBIDDEN_PROJECTION_FIELD_NAMES.has(normalizeFieldKey(key))) {
      continue
    }
    result[key] = scrubHiddenFields(entry)
  }
  return result as T
}

/**
 * Returns true if any path segment references forbidden Case Truth, Hidden
 * Facts, raw source JSON, or secrets (case-insensitive defense-in-depth check).
 */
export function isForbiddenClinMeshMiragePath(virtualPath: string): boolean {
  const normalized = virtualPath.replaceAll('\\', '/').toLowerCase()
  const segments = normalized.split('/').filter(segment => segment.length > 0)
  for (const segment of segments) {
    if (FORBIDDEN_EXACT_SEGMENTS.has(segment)) {
      return true
    }
    for (const needle of FORBIDDEN_SEGMENT_SUBSTRINGS) {
      if (segment.includes(needle)) {
        return true
      }
    }
  }
  return false
}

function normalizeVirtualFilePath(rawPath: string): string {
  const replaced = rawPath.replaceAll('\\', '/').trim()
  const segments = replaced.split('/').filter(segment => segment.length > 0 && segment !== '.')
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`Virtual file path must not contain "..": ${rawPath}`)
    }
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[^A-Za-z0-9._-]+/g, '_')
    .replaceAll(/^\.+|\.+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 120) : 'item'
}

function guessContentType(path: string): ContentType {
  if (path.endsWith('.json')) return ContentType.JSON
  if (path.endsWith('.csv')) return ContentType.CSV
  return ContentType.TEXT
}

function encodeFileValue(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? TEXT_ENCODER.encode(value) : new Uint8Array(value)
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(scrubHiddenFields(value), null, 2)}\n`
}

function formatJsonLines(items: readonly unknown[]): string {
  if (items.length === 0) return ''
  return `${items.map(item => JSON.stringify(scrubHiddenFields(item))).join('\n')}\n`
}

interface MaterializedTree {
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly dirs: ReadonlySet<string>
  readonly modifiedAt: string
}

function buildMaterializedTree(
  entries: Readonly<Record<string, string | Uint8Array>>,
  modifiedAt: string,
): MaterializedTree {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])

  for (const [rawPath, content] of Object.entries(entries)) {
    const filePath = normalizeVirtualFilePath(rawPath)
    if (filePath === '/') continue
    files.set(filePath, encodeFileValue(content))
    let cursor = filePath.slice(0, filePath.lastIndexOf('/'))
    while (cursor.length > 0) {
      dirs.add(cursor)
      cursor = cursor.slice(0, cursor.lastIndexOf('/'))
    }
  }

  return { files, dirs, modifiedAt }
}

export type ClinMeshReadOnlyTreeSource =
  | Readonly<Record<string, string | Uint8Array>>
  | (() => Promise<Readonly<Record<string, string | Uint8Array>>> | Readonly<Record<string, string | Uint8Array>>)

export interface ClinMeshReadOnlyVfsOptions {
  readonly name?: string
  readonly vfsMd?: string
  readonly modifiedAt?: string
}

/**
 * Strictly read-only `BaseVFS` subclass backing ClinMesh Mirage mounts.
 *
 * Implements ONLY `readdir`, `read`, and `stat` (inheriting `exists` via
 * `stat`). All mutating VFS methods (`write`, `unlink`, `mkdir`, `rmdir`,
 * `rename`, `setattr`, `truncate`, `append`, etc.) are intentionally omitted
 * so `supports(op)` is `false` and POSIX mutations fail cleanly with `ENOTSUP`
 * / `EROFS` / `EACCES`.
 */
export class ClinMeshReadOnlyVFS extends BaseVFS {
  override readonly name: string
  override readonly cachesReads = false
  override readonly sizesAlwaysKnown = true
  override readonly soleWriter = true
  override readonly indexTtl = 0

  readonly #source: ClinMeshReadOnlyTreeSource
  readonly #modifiedAt: string
  #cachedTree: MaterializedTree | undefined

  constructor(source: ClinMeshReadOnlyTreeSource, options: ClinMeshReadOnlyVfsOptions = {}) {
    super({
      name: options.name ?? 'clinmesh-readonly',
      ...(options.vfsMd === undefined ? {} : { vfsMd: options.vfsMd }),
      cachesReads: false,
      sizesAlwaysKnown: true,
    })
    this.name = options.name ?? 'clinmesh-readonly'
    this.#source = source
    this.#modifiedAt = options.modifiedAt ?? '2026-01-01T00:00:00.000Z'
  }

  async #tree(): Promise<MaterializedTree> {
    if (this.#cachedTree !== undefined) return this.#cachedTree
    const raw = typeof this.#source === 'function' ? await this.#source() : this.#source
    this.#cachedTree = buildMaterializedTree(raw, this.#modifiedAt)
    return this.#cachedTree
  }

  #assertParentsExistOrThrow(tree: MaterializedTree, path: PathSpec, normalized: string): void {
    const segments = normalized.split('/').filter(Boolean)
    let prefix = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix += `/${segments[index]!}`
      if (tree.files.has(prefix)) {
        throw enotdir(path)
      }
      if (!tree.dirs.has(prefix)) {
        throw enoent(path)
      }
    }
  }

  #statKey(tree: MaterializedTree, key: string): FileStat | null {
    const basename = key === '/' ? '/' : key.slice(key.lastIndexOf('/') + 1)
    if (tree.dirs.has(key)) {
      return new FileStat({
        name: basename,
        type: FileType.DIRECTORY,
        modified: tree.modifiedAt,
        mode: 0o555,
      })
    }
    const bytes = tree.files.get(key)
    if (bytes === undefined) return null
    return new FileStat({
      name: basename,
      type: FileType.FILE,
      size: bytes.byteLength,
      modified: tree.modifiedAt,
      content: guessContentType(key),
      mode: 0o444,
    })
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const tree = await this.#tree()
    const normalized = normalizeVirtualFilePath(path.mountPath)
    const found = this.#statKey(tree, normalized)
    if (found !== null) return found
    this.#assertParentsExistOrThrow(tree, path, normalized)
    throw enoent(path)
  }

  override async readdir(path: PathSpec): Promise<readonly FileStat[]> {
    const tree = await this.#tree()
    const target = path.pattern !== null ? path.dir : path
    const normalized = normalizeVirtualFilePath(target.mountPath)
    if (tree.files.has(normalized)) {
      throw enotdir(path)
    }
    if (!tree.dirs.has(normalized)) {
      this.#assertParentsExistOrThrow(tree, path, normalized)
      throw enoent(path)
    }
    const prefix = normalized === '/' ? '/' : `${normalized}/`
    const childKeys = new Set<string>()
    for (const dirKey of tree.dirs) {
      if (dirKey === normalized || !dirKey.startsWith(prefix)) continue
      const slash = dirKey.indexOf('/', prefix.length)
      childKeys.add(slash === -1 ? dirKey : dirKey.slice(0, slash))
    }
    for (const fileKey of tree.files.keys()) {
      if (!fileKey.startsWith(prefix)) continue
      const slash = fileKey.indexOf('/', prefix.length)
      childKeys.add(slash === -1 ? fileKey : fileKey.slice(0, slash))
    }
    const sorted = [...childKeys].toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    const entries: FileStat[] = []
    for (const childKey of sorted) {
      const stat = this.#statKey(tree, childKey)
      if (stat !== null) entries.push(stat)
    }
    return entries
  }

  override async read(path: PathSpec): Promise<Uint8Array> {
    const tree = await this.#tree()
    const normalized = normalizeVirtualFilePath(path.mountPath)
    if (tree.dirs.has(normalized)) {
      throw eisdir(path)
    }
    const bytes = tree.files.get(normalized)
    if (bytes === undefined) {
      this.#assertParentsExistOrThrow(tree, path, normalized)
      throw enoent(path)
    }
    return bytes
  }
}

/**
 * Builds the default fail-closed Mirage admission `Policy` for ClinMesh:
 * - Denies ANY mutating VFS operation (`write`, `unlink`, `mkdir`, `rmdir`,
 *   `rename`, `setattr`, `truncate`, `append`, etc.).
 * - Denies ANY VFS access whose virtual or mount path contains Case Truth,
 *   Hidden Fact, raw source JSON, or secret segments (defense-in-depth beside
 *   Mirage's native `SessionProfile` hide layer).
 * - Denies outbound network connections.
 */
export function createClinMeshMiragePolicy(): Policy {
  return {
    preVfs(ctx: VfsContext) {
      if (
        ctx.write === true
        || MUTATING_VFS_OPS.has(ctx.call.name)
        || (ctx.call.effect !== 'read' && ctx.call.effect !== 'metadata')
      ) {
        return {
          kind: 'deny',
          reason: `ClinMesh Mirage VFS is strictly read-only; mutating operation "${ctx.call.name}" is forbidden`,
        }
      }
      if (
        isForbiddenClinMeshMiragePath(ctx.path.virtual)
        || isForbiddenClinMeshMiragePath(ctx.path.vfsPath)
      ) {
        return {
          kind: 'deny',
          reason: 'Access to hidden Case Truth, Hidden Facts, or Secrets is prohibited',
        }
      }
      return null
    },
    preNetwork() {
      return {
        kind: 'deny',
        reason: 'Outbound network access is disabled in ClinMesh Mirage workspaces',
      }
    },
  }
}

const CASE_INSENSITIVE_EXTRA_HIDE_PATTERNS = [
  '/**/[Tt][Rr][Uu][Tt][Hh]',
  '/**/[Tt][Rr][Uu][Tt][Hh]/**',
  '/**/[Tt][Rr][Uu][Tt][Hh].[Jj][Ss][Oo][Nn]',
  '/**/[Hh][Ii][Dd][Dd][Ee][Nn]',
  '/**/[Hh][Ii][Dd][Dd][Ee][Nn]/**',
  '/**/[Ss][Ee][Cc][Rr][Ee][Tt][Ss]',
  '/**/[Ss][Ee][Cc][Rr][Ee][Tt][Ss]/**',
  '/**/[Ss][Ee][Cc][Rr][Ee][Tt][Ss].[Jj][Ss][Oo][Nn]',
] as const

/**
 * Compiles the canonical ClinMesh read-only Mirage `SessionProfile` with hard
 * Case Truth / Hidden Fact / Secrets hiding and `network: false`.
 */
export function createClinMeshSessionProfile(
  extraHidePatterns: readonly string[] = [],
): SessionProfile {
  return SessionProfile({
    paths: {
      hide: [
        ...CLINMESH_MIRAGE_HIDE_PATTERNS,
        ...CASE_INSENSITIVE_EXTRA_HIDE_PATTERNS,
        ...extraHidePatterns,
      ],
    },
    network: false,
  })
}

// ── Read-Only Projection Provider Interfaces ────────────────────────────────

export interface ClinMeshCatalogVfsProvider {
  listAssets(): Promise<readonly unknown[]> | readonly unknown[]
  listPacks?(): Promise<unknown> | unknown
  listPackActivations?(): Promise<readonly unknown[]> | readonly unknown[]
  listRemotes?(): Promise<readonly unknown[]> | readonly unknown[]
  getLineage?(assetId: string, version?: string): Promise<unknown> | unknown
}

export interface ClinMeshReferenceEntryProjection {
  readonly id: string
  readonly domain: string
  readonly code?: string
  readonly name: string
  readonly summary?: string
}

export interface ClinMeshReferenceVfsProvider {
  getStatus?(): Promise<unknown> | unknown
  listPackages?(): Promise<readonly unknown[]> | readonly unknown[]
  listSummaryEntries?(): Promise<readonly ClinMeshReferenceEntryProjection[]> | readonly ClinMeshReferenceEntryProjection[]
}

export interface ClinMeshGuidelineTopicProjection {
  readonly id: string
  readonly title: string
  readonly publisher?: string
  readonly version?: string
  readonly status?: string
  readonly passageCount?: number
  readonly terms?: readonly string[]
  readonly summary?: string
  readonly contentMarkdown?: string
}

export interface ClinMeshGuidelinesVfsProvider {
  listTopics(): Promise<readonly ClinMeshGuidelineTopicProjection[]> | readonly ClinMeshGuidelineTopicProjection[]
}

export interface ClinMeshLakehouseTableProjection {
  readonly tableName: string
  readonly description?: string
  readonly columns: readonly unknown[]
  readonly currentVersion?: number
  readonly latestRowCount?: number
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface ClinMeshLakehouseVfsProvider {
  getStatus(): Promise<unknown> | unknown
  listTables(): Promise<readonly ClinMeshLakehouseTableProjection[]> | readonly ClinMeshLakehouseTableProjection[]
  listSnapshots?(tableName: string): Promise<readonly unknown[]> | readonly unknown[]
  sampleRows?(tableName: string, limit?: number): Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[]
}

export interface ClinMeshCaseProjection {
  readonly caseId: string
  readonly title?: string
  readonly packId?: string
  readonly version?: string
  readonly caseType?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly externalHistory?: readonly unknown[]
  readonly patientPersonaSummary?: unknown
  readonly [key: string]: unknown
}

export interface ClinMeshCasesVfsProvider {
  listCases(): Promise<readonly ClinMeshCaseProjection[]> | readonly ClinMeshCaseProjection[]
}

export interface ClinMeshClinicalReadViewProvider {
  readSummary(): Promise<string> | string
  readLabs(): Promise<string> | string
  readImaging(): Promise<string> | string
  readMedications(): Promise<string> | string
  readVitals(): Promise<string> | string
  listMentions(): Promise<readonly unknown[]> | readonly unknown[]
}

export interface CreateClinMeshMirageWorkspaceOptions {
  readonly workspaceId?: string
  readonly catalog?: ClinMeshCatalogVfsProvider
  readonly reference?: ClinMeshReferenceVfsProvider
  readonly guidelines?: ClinMeshGuidelinesVfsProvider
  readonly lakehouse?: ClinMeshLakehouseVfsProvider
  readonly cases?: ClinMeshCasesVfsProvider
  readonly clinicalReadView?: ClinMeshClinicalReadViewProvider
  /**
   * Optional raw files injected directly into `/data/cases` before Mirage's
   * hide profile & `preVfs` policy execute (used for direct defense-in-depth
   * hide verification tests).
   */
  readonly extraCasesFiles?: Readonly<Record<string, string | Uint8Array>>
  /** Optional custom read-only VFS override for `/data/cases`. */
  readonly casesVfsOverride?: BaseVFS
  /** Optional virtual `clinmesh` CLI instance to register on the workspace. */
  readonly cli?: CLI
  /** Additional hide patterns appended to `CLINMESH_MIRAGE_HIDE_PATTERNS`. */
  readonly extraHidePatterns?: readonly string[]
  /** Additional Mirage policies appended after the mandatory ClinMesh policy. */
  readonly extraPolicies?: readonly Policy[]
  /** Deterministic mtime stamp for projected virtual files. */
  readonly modifiedAt?: string
}

async function buildCatalogFiles(
  provider: ClinMeshCatalogVfsProvider | undefined,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {
    '/README.md': [
      '# ClinMesh Data Catalog (Read-Only)',
      '',
      '- `assets.json`: Registered dataset/pack asset manifests.',
      '- `packs.json`: Installed, active, and declarative packs.',
      '- `activations.json`: Active pack bindings by scope.',
      '- `remotes.json`: Redacted artifact remote configurations (secrets omitted).',
      '- `assets/<id>.json`: Per-asset manifest and lineage metadata.',
      '',
    ].join('\n'),
  }
  if (provider === undefined) {
    files['/assets.json'] = formatJson([])
    files['/packs.json'] = formatJson({ installed: [], active: [], workspaceDeclarative: [] })
    files['/activations.json'] = formatJson([])
    files['/remotes.json'] = formatJson([])
    return files
  }

  const [assets, packs, activations, remotes] = await Promise.all([
    Promise.resolve(provider.listAssets()),
    provider.listPacks === undefined
      ? Promise.resolve({ installed: [], active: [], workspaceDeclarative: [] })
      : Promise.resolve(provider.listPacks()),
    provider.listPackActivations === undefined
      ? Promise.resolve([])
      : Promise.resolve(provider.listPackActivations()),
    provider.listRemotes === undefined
      ? Promise.resolve([])
      : Promise.resolve(provider.listRemotes()),
  ])

  const scrubbedAssets = assets.map(asset => scrubHiddenFields(asset))
  files['/assets.json'] = formatJson(scrubbedAssets)
  files['/packs.json'] = formatJson(packs)
  files['/activations.json'] = formatJson(activations)
  files['/remotes.json'] = formatJson(remotes)

  for (const rawAsset of scrubbedAssets.slice(0, 200)) {
    if (rawAsset === null || typeof rawAsset !== 'object') continue
    const record = rawAsset as Record<string, unknown>
    const assetId = typeof record.assetId === 'string'
      ? record.assetId
      : typeof record.id === 'string'
        ? record.id
        : undefined
    const version = typeof record.version === 'string' ? record.version : undefined
    if (assetId === undefined) continue
    const lineage = provider.getLineage === undefined
      ? undefined
      : await Promise.resolve(provider.getLineage(assetId, version))
    const safeName = sanitizeFileSegment(version === undefined ? assetId : `${assetId}@${version}`)
    files[`/assets/${safeName}.json`] = formatJson(
      lineage === undefined ? record : { ...record, lineage },
    )
  }

  return files
}

async function buildReferenceFiles(
  provider: ClinMeshReferenceVfsProvider | undefined,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {
    '/README.md': [
      '# ClinMesh Reference Data (Read-Only)',
      '',
      '- `status.json`: Active reference release, lock provenance, and hospital pack metadata.',
      '- `packages.json`: Reference data package metadata.',
      '- `entries.jsonl`: Searchable reference summary entries (one JSON object per line).',
      '',
    ].join('\n'),
  }
  if (provider === undefined) {
    files['/status.json'] = formatJson({ activeRelease: null })
    files['/packages.json'] = formatJson([])
    files['/entries.jsonl'] = ''
    return files
  }

  const [status, packages, entries] = await Promise.all([
    provider.getStatus === undefined ? Promise.resolve({ activeRelease: null }) : Promise.resolve(provider.getStatus()),
    provider.listPackages === undefined ? Promise.resolve([]) : Promise.resolve(provider.listPackages()),
    provider.listSummaryEntries === undefined ? Promise.resolve([]) : Promise.resolve(provider.listSummaryEntries()),
  ])

  files['/status.json'] = formatJson(status)
  files['/packages.json'] = formatJson(packages)
  files['/entries.jsonl'] = formatJsonLines(entries)
  return files
}

async function buildGuidelinesFiles(
  provider: ClinMeshGuidelinesVfsProvider | undefined,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {
    '/README.md': [
      '# ClinMesh Offline Clinical Guidelines (Read-Only)',
      '',
      '- `index.json`: Registered offline clinical guideline sources and topics.',
      '- `topics/<id>.md`: Offline guideline topic summaries and passages.',
      '',
    ].join('\n'),
  }
  if (provider === undefined) {
    files['/index.json'] = formatJson([])
    return files
  }

  const topics = await Promise.resolve(provider.listTopics())
  const scrubbedTopics = topics.map(topic => scrubHiddenFields(topic))
  files['/index.json'] = formatJson(
    scrubbedTopics.map(topic => ({
      id: topic.id,
      title: topic.title,
      ...(topic.publisher === undefined ? {} : { publisher: topic.publisher }),
      ...(topic.version === undefined ? {} : { version: topic.version }),
      ...(topic.status === undefined ? {} : { status: topic.status }),
      ...(topic.passageCount === undefined ? {} : { passageCount: topic.passageCount }),
      ...(topic.terms === undefined ? {} : { terms: topic.terms }),
    })),
  )

  for (const topic of scrubbedTopics.slice(0, 200)) {
    const safeId = sanitizeFileSegment(topic.id)
    const body = topic.contentMarkdown ?? [
      `# ${topic.title}`,
      '',
      ...(topic.publisher === undefined ? [] : [`- Publisher: ${topic.publisher}`]),
      ...(topic.version === undefined ? [] : [`- Version: ${topic.version}`]),
      ...(topic.status === undefined ? [] : [`- Status: ${topic.status}`]),
      ...(topic.passageCount === undefined ? [] : [`- Passages: ${topic.passageCount}`]),
      ...(topic.terms !== undefined && topic.terms.length > 0 ? [`- Terms: ${topic.terms.join(', ')}`] : []),
      ...(topic.summary === undefined ? [] : ['', topic.summary]),
      '',
    ].join('\n')
    files[`/topics/${safeId}.md`] = body.endsWith('\n') ? body : `${body}\n`
  }

  return files
}

async function buildLakehouseFiles(
  provider: ClinMeshLakehouseVfsProvider | undefined,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {
    '/README.md': [
      '# ClinMesh Analytical Lakehouse (Read-Only)',
      '',
      '- `status.json`: Lakehouse activation status and DuckDB/DuckLake metadata.',
      '- `tables.json`: Analytical table summaries (present when lakehouse is active).',
      '- `tables/<tableName>/{schema.json,snapshots.json,rows.jsonl}`: Table projections.',
      '',
    ].join('\n'),
  }
  if (provider === undefined) {
    files['/status.json'] = formatJson({
      active: false,
      reason: 'Optional lakehouse module is disabled or inactive; DuckDB was not loaded',
      tableCount: 0,
    })
    return files
  }

  const [status, tables] = await Promise.all([
    Promise.resolve(provider.getStatus()),
    Promise.resolve(provider.listTables()),
  ])

  const statusObj = status !== null && typeof status === 'object' && !Array.isArray(status)
    ? { active: true, ...(status as Record<string, unknown>) }
    : { active: true, status }

  files['/status.json'] = formatJson(statusObj)
  files['/tables.json'] = formatJson(tables)

  for (const table of tables.slice(0, 100)) {
    const safeTable = sanitizeFileSegment(table.tableName)
    files[`/tables/${safeTable}/schema.json`] = formatJson({
      tableName: table.tableName,
      ...(table.description === undefined ? {} : { description: table.description }),
      columns: table.columns,
      ...(table.currentVersion === undefined ? {} : { currentVersion: table.currentVersion }),
      ...(table.latestRowCount === undefined ? {} : { latestRowCount: table.latestRowCount }),
    })

    const snapshots = provider.listSnapshots === undefined
      ? []
      : await Promise.resolve(provider.listSnapshots(table.tableName))
    files[`/tables/${safeTable}/snapshots.json`] = formatJson(snapshots)

    const rows = provider.sampleRows === undefined
      ? []
      : await Promise.resolve(provider.sampleRows(table.tableName, 200))
    files[`/tables/${safeTable}/rows.jsonl`] = formatJsonLines(rows)
  }

  return files
}

async function buildCasesFiles(
  provider: ClinMeshCasesVfsProvider | undefined,
  extraCasesFiles: Readonly<Record<string, string | Uint8Array>> | undefined,
): Promise<Record<string, string | Uint8Array>> {
  const files: Record<string, string | Uint8Array> = {
    '/README.md': [
      '# ClinMesh Case Packs & Visible Case Metadata (Read-Only)',
      '',
      'All Case Truth, Hidden Facts, and unrevealed diagnostic fields are strictly',
      'scrubbed at projection time and hidden by the Mirage SessionProfile.',
      '',
      '- `index.json`: Visible case and case-pack summaries.',
      '- `<caseId>/metadata.json`: Scrubbed case metadata.',
      '- `<caseId>/external-history.json`: Visible external history records.',
      '- `<caseId>/persona.json`: Visible patient persona summary.',
      '',
    ].join('\n'),
  }

  const cases = provider === undefined ? [] : await Promise.resolve(provider.listCases())
  const scrubbedCases = cases.map(entry => scrubHiddenFields(entry))

  files['/index.json'] = formatJson(
    scrubbedCases.map(entry => ({
      caseId: entry.caseId,
      ...(entry.title === undefined ? {} : { title: entry.title }),
      ...(entry.packId === undefined ? {} : { packId: entry.packId }),
      ...(entry.version === undefined ? {} : { version: entry.version }),
      ...(entry.caseType === undefined ? {} : { caseType: entry.caseType }),
    })),
  )

  for (const entry of scrubbedCases.slice(0, 200)) {
    const safeCaseId = sanitizeFileSegment(entry.caseId)
    const {
      externalHistory,
      patientPersonaSummary,
      metadata,
      ...rest
    } = entry
    const mergedMetadata = {
      ...rest,
      ...(metadata === undefined ? {} : metadata),
    }
    files[`/${safeCaseId}/metadata.json`] = formatJson(mergedMetadata)
    files[`/${safeCaseId}/external-history.json`] = formatJson(externalHistory ?? [])
    files[`/${safeCaseId}/persona.json`] = formatJson(patientPersonaSummary ?? null)
  }

  if (extraCasesFiles !== undefined) {
    for (const [rawPath, content] of Object.entries(extraCasesFiles)) {
      files[normalizeVirtualFilePath(rawPath)] = content
    }
  }

  return files
}

async function buildClinicalReadViewFiles(
  provider: ClinMeshClinicalReadViewProvider | undefined,
): Promise<Record<string, string>> {
  if (provider === undefined) {
    return {
      '/summary.md': '当前未打开具体病例，暂无可读取的接诊摘要。\n',
      '/labs.md': '当前未打开具体病例，暂无检验结果。\n',
      '/imaging.md': '当前未打开具体病例，暂无影像/检查/病理报告。\n',
      '/medications.md': '当前未打开具体病例，暂无处方与用药记录。\n',
      '/vitals.md': '当前未打开具体病例，暂无生命体征与问诊记录。\n',
      '/mentions.json': formatJson([]),
    }
  }

  const [summary, labs, imaging, medications, vitals, mentions] = await Promise.all([
    Promise.resolve(provider.readSummary()),
    Promise.resolve(provider.readLabs()),
    Promise.resolve(provider.readImaging()),
    Promise.resolve(provider.readMedications()),
    Promise.resolve(provider.readVitals()),
    Promise.resolve(provider.listMentions()),
  ])

  const ensureLf = (text: string): string => (text.endsWith('\n') ? text : `${text}\n`)

  return {
    '/summary.md': ensureLf(summary),
    '/labs.md': ensureLf(labs),
    '/imaging.md': ensureLf(imaging),
    '/medications.md': ensureLf(medications),
    '/vitals.md': ensureLf(vitals),
    '/mentions.json': formatJson(mentions),
  }
}

/**
 * Builds a hardened read-only Mirage `Workspace` mounting all 6 ClinMesh
 * projection paths with `MountMode.READ`, `network: false`, hard `Case Truth`
 * / `Hidden Fact` / `Secrets` hiding (`SessionProfile`), and a fail-closed
 * `preVfs` admission `Policy`.
 *
 * Callers MUST close the returned `Workspace` in a `try/finally` block.
 */
export function createClinMeshMirageWorkspace(
  options: CreateClinMeshMirageWorkspaceOptions = {},
): Workspace {
  const modifiedAt = options.modifiedAt ?? '2026-01-01T00:00:00.000Z'

  const catalogVfs = new ClinMeshReadOnlyVFS(
    () => buildCatalogFiles(options.catalog),
    {
      name: 'clinmesh-catalog',
      vfsMd: 'Read-only ClinMesh Data Catalog projection (`assets.json`, `packs.json`, `activations.json`, `remotes.json`).',
      modifiedAt,
    },
  )

  const referenceVfs = new ClinMeshReadOnlyVFS(
    () => buildReferenceFiles(options.reference),
    {
      name: 'clinmesh-reference',
      vfsMd: 'Read-only ClinMesh Reference Data projection (`status.json`, `packages.json`, `entries.jsonl`).',
      modifiedAt,
    },
  )

  const guidelinesVfs = new ClinMeshReadOnlyVFS(
    () => buildGuidelinesFiles(options.guidelines),
    {
      name: 'clinmesh-guidelines',
      vfsMd: 'Read-only ClinMesh Offline Clinical Guidelines projection (`index.json`, `topics/*.md`).',
      modifiedAt,
    },
  )

  const lakehouseVfs = new ClinMeshReadOnlyVFS(
    () => buildLakehouseFiles(options.lakehouse),
    {
      name: 'clinmesh-lakehouse',
      vfsMd: 'Read-only ClinMesh Lakehouse projection (`status.json`, `tables.json`, `tables/<name>/*`).',
      modifiedAt,
    },
  )

  const casesVfs: BaseVFS = options.casesVfsOverride ?? new ClinMeshReadOnlyVFS(
    () => buildCasesFiles(options.cases, options.extraCasesFiles),
    {
      name: 'clinmesh-cases',
      vfsMd: 'Read-only ClinMesh Case Packs & Visible Case Metadata projection (Case Truth & Hidden Facts hidden).',
      modifiedAt,
    },
  )

  const clinicalReadViewVfs = new ClinMeshReadOnlyVFS(
    () => buildClinicalReadViewFiles(options.clinicalReadView),
    {
      name: 'clinmesh-clinical-read-view',
      vfsMd: 'Read-only clinician-visible encounter view (`summary.md`, `labs.md`, `imaging.md`, `medications.md`, `vitals.md`, `mentions.json`).',
      modifiedAt,
    },
  )

  const sessionProfile = createClinMeshSessionProfile(options.extraHidePatterns)
  const policies: Policy[] = [
    createClinMeshMiragePolicy(),
    ...(options.extraPolicies ?? []),
  ]

  const workspace = new Workspace(
    {
      '/data/catalog': [catalogVfs, MountMode.READ],
      '/data/reference': [referenceVfs, MountMode.READ],
      '/data/guidelines': [guidelinesVfs, MountMode.READ],
      '/data/lakehouse': [lakehouseVfs, MountMode.READ],
      '/data/cases': [casesVfs, MountMode.READ],
      '/clinical/read-view': [clinicalReadViewVfs, MountMode.READ],
    },
    {
      mode: MountMode.READ,
      network: false,
      profiles: {
        'clinmesh-readonly': sessionProfile,
      },
      profile: 'clinmesh-readonly',
      policies,
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    },
  )

  if (options.cli !== undefined) {
    workspace.registerCli('clinmesh', options.cli)
  }

  return workspace
}
