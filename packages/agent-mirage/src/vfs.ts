import {
  BaseVFS,
  ContentType,
  FileStat,
  FileType,
  MountMode,
  type CommandContext,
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

export const CLINMESH_MIRAGE_OPTIONAL_RETRIEVAL_MOUNT = '/retrieval' as const

export interface ClinMeshRetrievalVfsItem {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly abstract: string
  readonly journal?: string | undefined
  readonly publishedAt?: string | undefined
  readonly jurisdiction: string
  readonly retention: string
  readonly identifiers: Record<string, string | undefined>
  readonly fullTextSections?: readonly { readonly heading: string; readonly locator: string; readonly text: string }[] | undefined
}

export interface ClinMeshRetrievalVfsProvider {
  listRetainedItems(): Promise<readonly ClinMeshRetrievalVfsItem[]> | readonly ClinMeshRetrievalVfsItem[]
}

const FORBIDDEN_HIDE_DIRECTORIES = [
  'truth',
  'hidden',
  'secrets',
] as const

const FORBIDDEN_HIDE_PREFIX_GLOBS = [
  'truth.*',
  'secret.*',
  'secrets.*',
  '.secrets*',
  '.env.*',
] as const

const FORBIDDEN_HIDE_EXACT_FILENAMES = [
  '.env',
  'golden-case.json',
  'case-source.json',
] as const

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
  'unrevealedfact',
  'raw_source_json',
  'raw-source-json',
  '.secrets',
] as const

/**
 * Mirage `SessionProfile.paths.hide` patterns enforcing hard `Case Truth`,
 * `Hidden Fact`, and `Secrets` isolation across `ls`, `find`, `grep` (silent
 * exclusion) and direct `cat`, `stat`, and `ws.vfs.read` (`ENOENT`).
 *
 * Mirage's `SessionProfile` requires every entry to be either an absolute path
 * pattern (starting with `/`) or a slashless component name glob (e.g. `*foo*`).
 */
export const CLINMESH_MIRAGE_HIDE_PATTERNS = [
  '/**/truth',
  '/**/truth/**',
  'truth.*',
  '/**/hidden',
  '/**/hidden/**',
  '/**/secrets',
  '/**/secrets/**',
  'secret.*',
  'secrets.*',
  '.secrets*',
  '/**/.env',
  '.env.*',
  '/**/golden-case.json',
  '/**/case-source.json',
  '*case-truth*',
  '*case_truth*',
  '*casetruth*',
  '*synthetic_case_truth*',
  '*synthetic-case-truth*',
  '*hidden-fact*',
  '*hidden_fact*',
  '*hiddenfact*',
  '*unrevealed-fact*',
  '*unrevealed_fact*',
  '*unrevealedfact*',
  '*raw_source_json*',
  '*raw-source-json*',
] as const

const FORBIDDEN_EXACT_SEGMENTS = new Set<string>([
  ...FORBIDDEN_HIDE_DIRECTORIES,
  '.secrets',
  ...FORBIDDEN_HIDE_EXACT_FILENAMES,
])

const FORBIDDEN_SEGMENT_PREFIXES = [
  'truth.',
  'secret.',
  'secrets.',
  '.secrets',
  '.env.',
] as const

const BLOCKED_NETWORK_COMMANDS = new Set([
  'curl',
  'wget',
])

/**
 * Converts an ASCII literal or glob fragment to a case-insensitive Mirage glob
 * by replacing every ASCII letter `a-z`/`A-Z` with `[Aa]`.
 */
export function toCaseInsensitiveGlob(literal: string): string {
  let result = ''
  for (const ch of literal) {
    if (ch >= 'a' && ch <= 'z') {
      result += `[${ch.toUpperCase()}${ch}]`
    } else if (ch >= 'A' && ch <= 'Z') {
      result += `[${ch}${ch.toLowerCase()}]`
    } else {
      result += ch
    }
  }
  return result
}

function buildCaseInsensitiveHidePatterns(): readonly string[] {
  const patterns = new Set<string>(CLINMESH_MIRAGE_HIDE_PATTERNS)

  for (const dir of FORBIDDEN_HIDE_DIRECTORIES) {
    const ci = toCaseInsensitiveGlob(dir)
    patterns.add(ci)
    patterns.add(`/**/${ci}`)
    patterns.add(`/**/${ci}/**`)
  }

  for (const prefixGlob of FORBIDDEN_HIDE_PREFIX_GLOBS) {
    const ci = toCaseInsensitiveGlob(prefixGlob)
    patterns.add(ci)
    patterns.add(`/**/${ci}`)
    patterns.add(`/**/${ci}/**`)
  }

  for (const filename of FORBIDDEN_HIDE_EXACT_FILENAMES) {
    const ci = toCaseInsensitiveGlob(filename)
    patterns.add(ci)
    patterns.add(`/**/${ci}`)
    patterns.add(`/**/${ci}/**`)
  }

  for (const needle of FORBIDDEN_SEGMENT_SUBSTRINGS) {
    const ci = toCaseInsensitiveGlob(needle)
    patterns.add(`*${ci}*`)
    patterns.add(`/**/*${ci}*`)
    patterns.add(`/**/*${ci}*/**`)
  }

  return [...patterns]
}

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
 * Facts, raw source JSON, Case Pack truth files, or secrets (case-insensitive
 * defense-in-depth check that splits on both `/` and `\` and trims per segment).
 */
export function isForbiddenClinMeshMiragePath(virtualPath: string): boolean {
  const segments = virtualPath
    .split(/[\\/]/)
    .map(segment => segment.trim().toLowerCase())
    .filter(segment => segment.length > 0)
  for (const segment of segments) {
    if (FORBIDDEN_EXACT_SEGMENTS.has(segment)) {
      return true
    }
    for (const prefix of FORBIDDEN_SEGMENT_PREFIXES) {
      if (segment.startsWith(prefix)) {
        return true
      }
    }
    for (const needle of FORBIDDEN_SEGMENT_SUBSTRINGS) {
      if (segment.includes(needle)) {
        return true
      }
    }
  }
  return false
}

/**
 * Normalizes trusted internal virtual file keys when materializing a read-only
 * tree. Rejects backslashes, NUL bytes, and `..` segments without trimming or
 * rewriting path components.
 */
function normalizeBuiltTreePath(rawPath: string): string {
  if (rawPath.includes('\\') || rawPath.includes('\0')) {
    throw new Error(`Virtual file path must not contain backslashes or NUL bytes: ${rawPath}`)
  }
  const segments = rawPath.split('/').filter(segment => segment.length > 0 && segment !== '.')
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`Virtual file path must not contain "..": ${rawPath}`)
    }
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

/**
 * Strictly resolves an untrusted POSIX lookup `PathSpec` matching Mirage's
 * path semantics without `.trim()` or backslash rewriting. Paths containing
 * `\`, `\0`, or `..` segments fail cleanly with `ENOENT`.
 */
function resolveLookupPath(target: PathSpec, errorPath: PathSpec = target): string {
  const raw = target.mountPath
  if (raw.includes('\\') || raw.includes('\0')) {
    throw enoent(errorPath)
  }
  const segments = raw.split('/').filter(segment => segment.length > 0 && segment !== '.')
  for (const segment of segments) {
    if (segment === '..') {
      throw enoent(errorPath)
    }
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function normalizeCommandBasename(command: string): string {
  const trimmed = command.trim()
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const base = slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1)
  return base.toLowerCase()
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
    const filePath = normalizeBuiltTreePath(rawPath)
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
    const normalized = resolveLookupPath(path)
    const found = this.#statKey(tree, normalized)
    if (found !== null) return found
    this.#assertParentsExistOrThrow(tree, path, normalized)
    throw enoent(path)
  }

  override async readdir(path: PathSpec): Promise<readonly FileStat[]> {
    const tree = await this.#tree()
    const target = path.pattern !== null ? path.dir : path
    const normalized = resolveLookupPath(target, path)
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
    const normalized = resolveLookupPath(path)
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
 * - Denies outbound network client builtins (`curl`, `wget`) at `preCommand`
 *   before any DNS lookup or socket call can fire.
 * - Denies ANY mutating VFS operation (`write`, `unlink`, `mkdir`, `rmdir`,
 *   `rename`, `setattr`, `truncate`, `append`, etc.).
 * - Denies ANY VFS access whose virtual or mount path contains Case Truth,
 *   Hidden Fact, raw source JSON, Case Pack truth files, or secret segments
 *   (defense-in-depth beside Mirage's native `SessionProfile` hide layer).
 * - Denies outbound network connections at `preNetwork`.
 */
export function createClinMeshMiragePolicy(): Policy {
  return {
    preCommand(ctx: CommandContext) {
      const cmdName = normalizeCommandBasename(ctx.command)
      if (BLOCKED_NETWORK_COMMANDS.has(cmdName)) {
        return {
          kind: 'deny',
          reason: `Network command "${cmdName}" is disabled in ClinMesh Mirage workspaces`,
        }
      }
      return null
    },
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

/**
 * Compiles the canonical ClinMesh read-only Mirage `SessionProfile` with hard
 * case-insensitive Case Truth / Hidden Fact / Secrets hiding and `network: false`.
 */
export function createClinMeshSessionProfile(
  extraHidePatterns: readonly string[] = [],
): SessionProfile {
  return SessionProfile({
    paths: {
      hide: [
        ...buildCaseInsensitiveHidePatterns(),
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

export interface ClinMeshCatalogRestrictedNotice {
  readonly roleCode: string
  readonly reason?: string | undefined
}

export interface ClinMeshLakehouseRestrictedNotice {
  readonly reason: string
}

export interface CreateClinMeshMirageWorkspaceOptions {
  readonly workspaceId?: string
  readonly catalog?: ClinMeshCatalogVfsProvider
  readonly catalogRestricted?: ClinMeshCatalogRestrictedNotice
  readonly reference?: ClinMeshReferenceVfsProvider
  readonly guidelines?: ClinMeshGuidelinesVfsProvider
  readonly lakehouse?: ClinMeshLakehouseVfsProvider
  readonly lakehouseRestricted?: ClinMeshLakehouseRestrictedNotice
  readonly cases?: ClinMeshCasesVfsProvider
  readonly clinicalReadView?: ClinMeshClinicalReadViewProvider
  /** Optional read-only projection of retained medical literature & guideline items at `/retrieval`. */
  readonly retrieval?: ClinMeshRetrievalVfsProvider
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
  restricted: ClinMeshCatalogRestrictedNotice | undefined,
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
  if (restricted !== undefined) {
    files['/status.json'] = formatJson({
      restricted: true,
      roleCode: restricted.roleCode,
      ...(restricted.reason === undefined ? {} : { reason: restricted.reason }),
      assets: [],
      packs: [],
      activations: [],
      remotes: [],
    })
    files['/assets.json'] = formatJson([])
    files['/packs.json'] = formatJson({
      restricted: true,
      roleCode: restricted.roleCode,
      installed: [],
      active: [],
      workspaceDeclarative: [],
    })
    files['/activations.json'] = formatJson([])
    files['/remotes.json'] = formatJson([])
    return files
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
  restricted: ClinMeshLakehouseRestrictedNotice | undefined,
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
  if (restricted !== undefined) {
    files['/status.json'] = formatJson({
      enabled: false,
      active: false,
      restricted: true,
      reason: restricted.reason,
      tableCount: 0,
    })
    return files
  }
  if (provider === undefined) {
    files['/status.json'] = formatJson({
      enabled: false,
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
      files[normalizeBuiltTreePath(rawPath)] = content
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

async function buildRetrievalFiles(
  provider: ClinMeshRetrievalVfsProvider,
): Promise<Record<string, string>> {
  const items = await Promise.resolve(provider.listRetainedItems())
  const scrubbed = items.slice(0, 200).map(item => scrubHiddenFields(item))
  const files: Record<string, string> = {
    '/README.md': [
      '# ClinMesh Retained Medical Literature & Guidelines (Read-Only)',
      '',
      '- `index.json`: Retained item metadata, identifiers, and jurisdiction tags.',
      '- `<itemId>/metadata.json`: Full metadata for a retained item.',
      '- `<itemId>/content.md`: Readable abstract and retained sections.',
      '',
    ].join('\n'),
    '/index.json': formatJson(
      scrubbed.map(item => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        journal: item.journal ?? null,
        publishedAt: item.publishedAt ?? null,
        jurisdiction: item.jurisdiction,
        identifiers: item.identifiers,
      })),
    ),
  }

  for (const item of scrubbed) {
    const safeId = sanitizeFileSegment(item.id)
    files[`/${safeId}/metadata.json`] = formatJson(item)
    const sectionBlocks = (item.fullTextSections ?? []).map(
      s => `## ${s.heading} (${s.locator})\n\n${s.text}`,
    )
    files[`/${safeId}/content.md`] = [
      `# ${item.title}`,
      '',
      item.journal ? `- 来源：${item.journal}` : null,
      item.publishedAt ? `- 日期：${item.publishedAt}` : null,
      `- 法域：${item.jurisdiction}`,
      '',
      item.abstract ? `## 摘要\n\n${item.abstract}` : null,
      ...sectionBlocks,
      '',
    ].filter((line): line is string => line !== null).join('\n')
  }

  return files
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
    () => buildCatalogFiles(options.catalog, options.catalogRestricted),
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
    () => buildLakehouseFiles(options.lakehouse, options.lakehouseRestricted),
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

  const mounts: Record<string, [BaseVFS, MountMode]> = {
    '/data/catalog': [catalogVfs, MountMode.READ],
    '/data/reference': [referenceVfs, MountMode.READ],
    '/data/guidelines': [guidelinesVfs, MountMode.READ],
    '/data/lakehouse': [lakehouseVfs, MountMode.READ],
    '/data/cases': [casesVfs, MountMode.READ],
    '/clinical/read-view': [clinicalReadViewVfs, MountMode.READ],
  }

  if (options.retrieval !== undefined) {
    const retrievalProvider = options.retrieval
    mounts[CLINMESH_MIRAGE_OPTIONAL_RETRIEVAL_MOUNT] = [
      new ClinMeshReadOnlyVFS(
        () => buildRetrievalFiles(retrievalProvider),
        {
          name: 'clinmesh-retrieval',
          vfsMd: 'Read-only projection of retained medical literature and guideline items (`index.json`, `<itemId>/content.md`).',
          modifiedAt,
        },
      ),
      MountMode.READ,
    ]
  }

  const workspace = new Workspace(
    mounts,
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
