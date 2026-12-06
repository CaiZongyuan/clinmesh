import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
  computeJobOutputManifestSchema,
  computeVerificationReportSchema,
  type ComputeJobLineageEdge,
  type ComputeJobOutputFile,
  type ComputeJobQualitySummary,
  type ComputeJobSpec,
  type ComputeVerificationIssue,
  type ComputeVerificationReport,
} from '@clinmesh/contracts/compute-job'
import type { ClinMeshAssetManifest, ClinMeshDataContract, DataContractField } from '@clinmesh/contracts/data-foundation'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { withDuckDbConnection } from '@clinmesh/data-foundation/lakehouse'
import { externalRecipeOutputManifestSchema } from '@clinmesh/data-foundation/recipe-runner'
import { validateRecordsAgainstContract } from '@clinmesh/data-foundation/schemas'
import {
  assertSafeStorageKey,
  computeSha256Hex,
  contentAddressedBlobKey,
} from '@clinmesh/data-foundation/storage'
import { z } from 'zod'
import {
  ComputeError,
  hasControlCharacters,
  type ComputeErrorStatus,
} from '../domain/compute-provider.ts'
export {
  buildSanitizedComputeEnv,
  isForbiddenComputeEnvKey,
} from '../domain/env-sanitizer.ts'

const MAX_CONTRACT_VERIFY_ROWS = 500_000
const recordObjectSchema = z.record(z.string(), z.unknown())

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

export interface ResolveContainedPathOptions {
  readonly expectedKind: 'file' | 'directory'
  readonly label?: string
  readonly escapeErrorCode?: string
  readonly missingErrorCode?: string
  readonly escapeStatus?: ComputeErrorStatus
  readonly missingStatus?: ComputeErrorStatus
}

/**
 * Resolves `rawPath` strictly inside one of `allowedRoots`, walking every path segment
 * below the matching root with `lstatSync` to reject symlinks, NTFS junctions, non-directory
 * intermediates, and `realpathSync` escapes.
 */
export function resolveContainedPath(
  allowedRoots: readonly string[],
  rawPath: string,
  options: ResolveContainedPathOptions,
): string {
  const label = options.label ?? 'Path'
  const escapeCode = options.escapeErrorCode ?? 'COMPUTE_PATH_ESCAPE'
  const missingCode = options.missingErrorCode ?? 'COMPUTE_PATH_MISSING'
  const escapeStatus = options.escapeStatus ?? 403
  const missingStatus = options.missingStatus ?? 404

  if (rawPath.trim().length === 0 || hasControlCharacters(rawPath)) {
    throw new ComputeError(
      escapeCode,
      `${label} "${rawPath}" is empty or contains forbidden control characters`,
      escapeStatus,
    )
  }

  const normalizedRoots: Array<{ readonly absRoot: string; readonly realRoot: string }> = []
  for (const root of allowedRoots) {
    if (root.trim().length === 0) continue
    const absRoot = resolve(root)
    if (!existsSync(absRoot)) continue
    try {
      normalizedRoots.push({ absRoot, realRoot: realpathSync(absRoot) })
    } catch {
      // Skip unreadable root
    }
  }

  if (normalizedRoots.length === 0) {
    throw new ComputeError(
      escapeCode,
      `${label} "${rawPath}" cannot be validated because no allowed data roots exist`,
      escapeStatus,
    )
  }

  let sawMissingInsideRoot = false

  for (const { absRoot, realRoot } of normalizedRoots) {
    const candidates: string[] = []
    if (isAbsolute(rawPath)) {
      candidates.push(resolve(rawPath))
    } else {
      candidates.push(resolve(absRoot, rawPath))
      // Allow workspace-relative "data/..." references when absRoot itself is "<workspace>/data"
      const rootName = basename(absRoot).toLowerCase()
      if (
        rootName.length > 0
        && (rawPath.startsWith(`${rootName}/`) || rawPath.startsWith(`${rootName}\\`))
      ) {
        const parentResolved = resolve(dirname(absRoot), rawPath)
        if (!candidates.includes(parentResolved)) {
          candidates.push(parentResolved)
        }
      }
    }

    for (const candidateAbs of candidates) {
      const relLogical = relative(absRoot, candidateAbs)
      if (relLogical.length === 0 || relLogical.startsWith('..') || isAbsolute(relLogical)) {
        continue
      }

      const segments = relLogical.split(/[\\/]+/).filter(seg => seg.length > 0)
      if (segments.length === 0) continue

      let cursor = absRoot
      let missingHere = false
      for (let idx = 0; idx < segments.length; idx += 1) {
        cursor = resolve(cursor, segments[idx]!)
        const isFinal = idx === segments.length - 1
        let stat: ReturnType<typeof lstatSync>
        try {
          stat = lstatSync(cursor)
        } catch (error: unknown) {
          if (isErrnoCode(error, 'ENOENT')) {
            sawMissingInsideRoot = true
            missingHere = true
            break
          }
          throw error
        }

        if (stat.isSymbolicLink()) {
          throw new ComputeError(
            escapeCode,
            `${label} "${rawPath}" traverses forbidden symlink or junction at "${segments.slice(0, idx + 1).join('/')}"`,
            escapeStatus,
          )
        }
        if (!isFinal && !stat.isDirectory()) {
          throw new ComputeError(
            escapeCode,
            `${label} "${rawPath}" contains non-directory intermediate segment "${segments.slice(0, idx + 1).join('/')}"`,
            escapeStatus,
          )
        }
        if (isFinal) {
          if (options.expectedKind === 'file' && !stat.isFile()) {
            throw new ComputeError(
              escapeCode,
              `${label} "${rawPath}" must be a regular non-symlink file`,
              escapeStatus,
            )
          }
          if (options.expectedKind === 'directory' && !stat.isDirectory()) {
            throw new ComputeError(
              escapeCode,
              `${label} "${rawPath}" must be a non-symlink directory`,
              escapeStatus,
            )
          }
        }
      }

      if (missingHere) continue

      const realTarget = realpathSync(cursor)
      const relReal = relative(realRoot, realTarget)
      if (relReal.length === 0 || relReal.startsWith('..') || isAbsolute(relReal)) {
        throw new ComputeError(
          escapeCode,
          `${label} "${rawPath}" resolves outside allowed root "${realRoot}"`,
          escapeStatus,
        )
      }

      return realTarget
    }
  }

  if (sawMissingInsideRoot) {
    throw new ComputeError(
      missingCode,
      `${label} "${rawPath}" does not exist on disk inside allowed data roots`,
      missingStatus,
    )
  }

  throw new ComputeError(
    escapeCode,
    `${label} "${rawPath}" resolves outside allowed data roots`,
    escapeStatus,
  )
}

/**
 * Resolves a relative POSIX output path strictly inside `outputDir`, walking every segment
 * with `lstatSync` to reject symlinks, NTFS junctions, non-directory intermediates, and
 * path traversal escapes (matching `@clinmesh/data-foundation/recipe-runner` containment invariants).
 */
export function resolveContainedOutputFile(outputDir: string, relPosix: string): string {
  let safeKey: string
  try {
    safeKey = assertSafeStorageKey(relPosix)
  } catch (error: unknown) {
    throw new ComputeError(
      'COMPUTE_PATH_ESCAPE',
      `Unsafe output path "${relPosix}": ${error instanceof Error ? error.message : String(error)}`,
      400,
    )
  }

  const absRoot = resolve(outputDir)
  if (!existsSync(absRoot)) {
    throw new ComputeError(
      'COMPUTE_OUTPUT_MISSING',
      `Compute output directory does not exist: "${absRoot}"`,
      422,
    )
  }

  return resolveContainedPath([absRoot], safeKey, {
    expectedKind: 'file',
    label: 'Emitted compute file',
    escapeErrorCode: 'COMPUTE_PATH_ESCAPE',
    missingErrorCode: 'COMPUTE_OUTPUT_MISSING',
    escapeStatus: 422,
    missingStatus: 422,
  })
}

export interface VerifiedOutputFile {
  readonly file: ComputeJobOutputFile
  readonly absPath: string
  readonly bytes: Uint8Array
}

export interface VerifiedAssetBinding {
  readonly asset: ClinMeshAssetManifest
  readonly file: ComputeJobOutputFile
}

export interface JobOutputVerificationOutcome {
  readonly verified: boolean
  readonly report: ComputeVerificationReport
  readonly manifestSchemaVersion?: 'clinmesh.job-output.v1' | 'clinmesh.recipe-output.v1'
  readonly verifiedFiles: readonly VerifiedOutputFile[]
  readonly verifiedAssetBindings: readonly VerifiedAssetBinding[]
  readonly lineageEdges: readonly ComputeJobLineageEdge[]
  readonly qualitySummary?: ComputeJobQualitySummary
}

interface ParsedOutputManifest {
  readonly schemaVersion: 'clinmesh.job-output.v1' | 'clinmesh.recipe-output.v1'
  readonly assets: readonly ClinMeshAssetManifest[]
  readonly files: readonly ComputeJobOutputFile[]
  readonly lineageEdges: readonly ComputeJobLineageEdge[]
  readonly qualitySummary?: ComputeJobQualitySummary
}

function findOutputManifestCandidate(outputDir: string): {
  readonly relPath: 'job-output.json' | 'recipe-output.json'
  readonly absPath: string
} | undefined {
  for (const relPath of ['job-output.json', 'recipe-output.json'] as const) {
    const candidate = resolve(outputDir, relPath)
    if (existsSync(candidate)) {
      const contained = resolveContainedOutputFile(outputDir, relPath)
      return { relPath, absPath: contained }
    }
  }
  return undefined
}

function parseOutputManifestJson(rawJson: unknown): ParsedOutputManifest {
  if (typeof rawJson !== 'object' || rawJson === null || !('schemaVersion' in rawJson)) {
    throw new Error('Output manifest must be a JSON object with a schemaVersion field')
  }
  const version = rawJson.schemaVersion
  if (version === COMPUTE_JOB_OUTPUT_SCHEMA_VERSION) {
    const parsed = computeJobOutputManifestSchema.parse(rawJson)
    return {
      schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      assets: parsed.assets,
      files: parsed.files,
      lineageEdges: parsed.lineageEdges,
      ...(parsed.qualitySummary !== undefined ? { qualitySummary: parsed.qualitySummary } : {}),
    }
  }
  if (version === 'clinmesh.recipe-output.v1') {
    const parsed = externalRecipeOutputManifestSchema.parse(rawJson)
    return {
      schemaVersion: 'clinmesh.recipe-output.v1',
      assets: parsed.assets,
      files: parsed.files,
      lineageEdges: parsed.lineageEdges,
      ...(parsed.qualitySummary !== undefined ? { qualitySummary: parsed.qualitySummary } : {}),
    }
  }
  throw new Error(
    `Unsupported output manifest schemaVersion "${String(version)}" (expected "clinmesh.job-output.v1" or "clinmesh.recipe-output.v1")`,
  )
}

function parseJsonOrNdjsonRecords(bytes: Uint8Array, format: string): Readonly<Record<string, unknown>>[] | undefined {
  const lower = format.toLowerCase()
  if (lower !== 'json' && lower !== 'ndjson' && lower !== 'jsonl') return undefined
  const text = Buffer.from(bytes).toString('utf8').trim()
  if (text.length === 0) return []
  if (lower === 'json') {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed)) {
      const rows: Record<string, unknown>[] = []
      for (const item of parsed) {
        const checked = recordObjectSchema.safeParse(item)
        if (checked.success) rows.push(checked.data)
      }
      return rows
    }
    return undefined
  }
  const rows: Record<string, unknown>[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const parsed: unknown = JSON.parse(trimmed)
    const checked = recordObjectSchema.safeParse(parsed)
    if (checked.success) {
      rows.push(checked.data)
    }
  }
  return rows
}

function parseCsvGrid(rawText: string): string[][] {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
  if (text.trim().length === 0) return []

  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let i = 0

  while (i < text.length) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      continue
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true
      i += 1
      continue
    }
    if (ch === ',') {
      row.push(cell)
      cell = ''
      i += 1
      continue
    }
    if (ch === '\r') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i += (i + 1 < text.length && text[i + 1] === '\n') ? 2 : 1
      continue
    }
    if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i += 1
      continue
    }
    cell += ch
    i += 1
  }

  if (inQuotes) {
    throw new Error('Unterminated quoted CSV field')
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }

  return rows.filter(r => !(r.length === 1 && r[0] === ''))
}

function coerceCsvCell(rawValue: string, field: DataContractField | undefined): unknown {
  if (field === undefined) return rawValue
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) {
    if (field.type === 'string' && !field.nullable) return ''
    return null
  }
  switch (field.type) {
    case 'integer': {
      if (/^-?\d+$/.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isSafeInteger(parsed)) return parsed
      }
      return rawValue
    }
    case 'number': {
      if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isFinite(parsed)) return parsed
      }
      return rawValue
    }
    case 'boolean': {
      const lower = trimmed.toLowerCase()
      if (lower === 'true') return true
      if (lower === 'false') return false
      return rawValue
    }
    case 'object':
    case 'array': {
      try {
        return JSON.parse(trimmed)
      } catch {
        return rawValue
      }
    }
    default:
      return rawValue
  }
}

function parseCsvRecords(
  bytes: Uint8Array,
  contract: ClinMeshDataContract,
): Readonly<Record<string, unknown>>[] {
  const text = Buffer.from(bytes).toString('utf8')
  const grid = parseCsvGrid(text)
  if (grid.length === 0) return []
  const headers = grid[0]!.map(h => h.trim())
  const fieldByName = new Map(contract.fields.map(field => [field.name, field]))

  const records: Record<string, unknown>[] = []
  for (let rowIdx = 1; rowIdx < grid.length; rowIdx += 1) {
    const cells = grid[rowIdx]!
    const record: Record<string, unknown> = {}
    for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
      const colName = headers[colIdx]!
      if (colName.length === 0) continue
      const rawCell = cells[colIdx] ?? ''
      record[colName] = coerceCsvCell(rawCell, fieldByName.get(colName))
    }
    records.push(record)
  }
  return records
}

function isDuckDbStringifiedNumericType(duckType: string | undefined): boolean {
  if (duckType === undefined) return false
  const upper = duckType.trim().toUpperCase()
  return (
    upper === 'BIGINT'
    || upper === 'UBIGINT'
    || upper === 'HUGEINT'
    || upper === 'UHUGEINT'
    || upper.startsWith('DECIMAL')
    || upper.startsWith('NUMERIC')
  )
}

async function readParquetRecordsForContract(
  bytes: Uint8Array,
  contract: ClinMeshDataContract,
): Promise<Readonly<Record<string, unknown>>[]> {
  const scratchDir = await mkdtemp(join(tmpdir(), 'clinmesh-parquet-verify-'))
  const tempParquetPath = join(scratchDir, 'verified.parquet')
  try {
    await writeFile(tempParquetPath, bytes)
    const escaped = escapeSqlLiteral(toDuckDbPath(tempParquetPath))
    const fieldByName = new Map(contract.fields.map(field => [field.name, field]))

    return await withDuckDbConnection(async (conn) => {
      await conn.run("SET memory_limit = '256MB'")
      await conn.run('SET threads = 1')

      const colTypes = new Map<string, string>()
      const descReader = await conn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet(${escaped})`)
      for (const descRow of descReader.getRowObjectsJson()) {
        if (typeof descRow.column_name === 'string' && typeof descRow.column_type === 'string') {
          colTypes.set(descRow.column_name, descRow.column_type)
        }
      }

      const reader = await conn.runAndReadAll(
        `SELECT * FROM read_parquet(${escaped}) LIMIT ${MAX_CONTRACT_VERIFY_ROWS + 1}`,
      )
      const rawRows = reader.getRowObjectsJson()
      if (rawRows.length > MAX_CONTRACT_VERIFY_ROWS) {
        throw new Error(`Parquet payload exceeds maximum contract verification row budget (${MAX_CONTRACT_VERIFY_ROWS})`)
      }

      return rawRows.map((row) => {
        const normalized: Record<string, unknown> = { ...row }
        for (const [colName, rawVal] of Object.entries(normalized)) {
          if (typeof rawVal !== 'string') continue
          const field = fieldByName.get(colName)
          if (field === undefined) continue
          if (
            (field.type === 'integer' || field.type === 'number')
            && isDuckDbStringifiedNumericType(colTypes.get(colName))
          ) {
            const parsed = Number(rawVal)
            if (Number.isFinite(parsed) && (field.type === 'number' || Number.isSafeInteger(parsed))) {
              normalized[colName] = parsed
            }
          }
        }
        return normalized
      })
    })
  } finally {
    await rm(scratchDir, { recursive: true, force: true })
  }
}

async function extractRecordsForContract(
  bytes: Uint8Array,
  format: string,
  contract: ClinMeshDataContract,
): Promise<Readonly<Record<string, unknown>>[] | undefined> {
  const lower = format.toLowerCase()
  if (lower === 'json' || lower === 'ndjson' || lower === 'jsonl') {
    return parseJsonOrNdjsonRecords(bytes, lower)
  }
  if (lower === 'csv') {
    return parseCsvRecords(bytes, contract)
  }
  if (lower === 'parquet') {
    return readParquetRecordsForContract(bytes, contract)
  }
  return undefined
}

/**
 * Verifies emitted Compute Job outputs strictly fail-closed BEFORE any BlobStore or DataCatalog write:
 * 1. Manifest presence & Zod schema (`clinmesh.job-output.v1` or `clinmesh.recipe-output.v1`).
 * 2. Quality gate (`qualitySummary.passed !== false`).
 * 3. Path containment (rejects symlinks/junctions/traversal) & single-read in-memory SHA-256 + byteLength verification.
 * 4. Required expectedOutputs presence.
 * 5. Asset-to-file binding (no unverified external URIs) & Data Contract check for JSON, NDJSON, CSV, and Parquet.
 */
export async function verifyJobOutputs(input: {
  readonly spec: ComputeJobSpec
  readonly outputDir: string
  readonly catalog?: DataCatalogStore | undefined
  readonly now?: () => Date
}): Promise<JobOutputVerificationOutcome> {
  const verifiedAt = (input.now ?? (() => new Date()))().toISOString()
  const issues: ComputeVerificationIssue[] = []

  let manifestCandidate: ReturnType<typeof findOutputManifestCandidate>
  try {
    manifestCandidate = findOutputManifestCandidate(input.outputDir)
  } catch (error: unknown) {
    issues.push({
      code: error instanceof ComputeError ? error.code : 'OUTPUT_MANIFEST_UNREADABLE',
      severity: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
    return {
      verified: false,
      report: computeVerificationReportSchema.parse({
        verified: false,
        verifiedFileCount: 0,
        verifiedAssetCount: 0,
        issues,
        verifiedAt,
      }),
      verifiedFiles: [],
      verifiedAssetBindings: [],
      lineageEdges: [],
    }
  }

  if (manifestCandidate === undefined) {
    issues.push({
      code: 'OUTPUT_MANIFEST_MISSING',
      severity: 'error',
      message: 'Compute job exited without emitting job-output.json or recipe-output.json in outputDir',
    })
    return {
      verified: false,
      report: computeVerificationReportSchema.parse({
        verified: false,
        verifiedFileCount: 0,
        verifiedAssetCount: 0,
        issues,
        verifiedAt,
      }),
      verifiedFiles: [],
      verifiedAssetBindings: [],
      lineageEdges: [],
    }
  }

  let manifest: ParsedOutputManifest
  try {
    const rawText = await readFile(manifestCandidate.absPath, 'utf8')
    manifest = parseOutputManifestJson(JSON.parse(rawText))
  } catch (error: unknown) {
    issues.push({
      code: 'OUTPUT_MANIFEST_INVALID',
      severity: 'error',
      path: manifestCandidate.relPath,
      message: `Invalid output manifest "${manifestCandidate.relPath}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    })
    return {
      verified: false,
      report: computeVerificationReportSchema.parse({
        verified: false,
        verifiedFileCount: 0,
        verifiedAssetCount: 0,
        issues,
        verifiedAt,
      }),
      verifiedFiles: [],
      verifiedAssetBindings: [],
      lineageEdges: [],
    }
  }

  if (manifest.qualitySummary?.passed === false) {
    issues.push({
      code: 'QUALITY_GATE_FAILED',
      severity: 'error',
      path: manifestCandidate.relPath,
      message: `Output quality gate failed (${manifest.qualitySummary.errorCount} error(s), ${manifest.qualitySummary.warningCount} warning(s))${
        manifest.qualitySummary.notes ? `: ${manifest.qualitySummary.notes}` : ''
      }`,
    })
  }

  // Verify every declared file on disk with containment + single-read in-memory SHA-256 + byteLength
  const verifiedFiles: VerifiedOutputFile[] = []
  const verifiedBySha = new Map<string, VerifiedOutputFile>()
  const verifiedByPath = new Map<string, VerifiedOutputFile>()

  for (const file of manifest.files) {
    try {
      const absPath = resolveContainedOutputFile(input.outputDir, file.path)
      const buf = await readFile(absPath)
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      const actualSha256 = computeSha256Hex(bytes)
      const actualByteLength = bytes.byteLength
      if (actualSha256 !== file.sha256 || actualByteLength !== file.byteLength) {
        issues.push({
          code: 'FILE_SHA256_MISMATCH',
          severity: 'error',
          path: file.path,
          message: `Emitted file "${file.path}" failed integrity verification (expected ${file.sha256}/${file.byteLength}B, actual ${actualSha256}/${actualByteLength}B)`,
        })
        continue
      }
      const verifiedFile: VerifiedOutputFile = { file, absPath, bytes }
      verifiedFiles.push(verifiedFile)
      verifiedBySha.set(file.sha256, verifiedFile)
      verifiedByPath.set(file.path, verifiedFile)
    } catch (error: unknown) {
      issues.push({
        code: error instanceof ComputeError ? error.code : 'FILE_VERIFICATION_FAILED',
        severity: 'error',
        path: file.path,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // Verify required expectedOutputs exist
  for (const expected of input.spec.expectedOutputs) {
    if (expected.required && !verifiedByPath.has(expected.path)) {
      issues.push({
        code: 'EXPECTED_OUTPUT_MISSING',
        severity: 'error',
        path: expected.path,
        message: `Required expected output "${expected.path}" was not verified in emitted files`,
      })
    }
  }

  // Verify every asset binds strictly to a verified file
  const verifiedAssetBindings: VerifiedAssetBinding[] = []
  for (const asset of manifest.assets) {
    let matched: VerifiedOutputFile | undefined

    if (asset.storage.uri.includes('://')) {
      if (!asset.storage.uri.startsWith('blob://')) {
        issues.push({
          code: 'UNVERIFIED_ASSET_URI',
          severity: 'error',
          message: `Asset "${asset.id}@${asset.version}" declares unverified storage URI "${asset.storage.uri}"`,
        })
        continue
      }
      const declaredKey = asset.storage.uri.slice('blob://'.length)
      matched = [...verifiedBySha.values()].find(
        candidate => contentAddressedBlobKey(candidate.file.sha256) === declaredKey,
      )
      if (matched === undefined) {
        issues.push({
          code: 'ASSET_FILE_UNMATCHED',
          severity: 'error',
          message: `Asset "${asset.id}@${asset.version}" blob:// URI "${asset.storage.uri}" does not match any verified file`,
        })
        continue
      }
    } else {
      const normalizedUri = asset.storage.uri.replace(/^\.\//, '')
      matched = verifiedByPath.get(normalizedUri)
      if (matched === undefined) {
        issues.push({
          code: 'ASSET_FILE_UNMATCHED',
          severity: 'error',
          path: normalizedUri,
          message: `Asset "${asset.id}@${asset.version}" references file "${asset.storage.uri}" not found in verified emitted files`,
        })
        continue
      }
    }

    if (asset.storage.sha256 !== undefined && asset.storage.sha256 !== matched.file.sha256) {
      issues.push({
        code: 'ASSET_SHA256_MISMATCH',
        severity: 'error',
        path: matched.file.path,
        message: `Asset "${asset.id}@${asset.version}" sha256 disagrees with verified file "${matched.file.path}"`,
      })
      continue
    }
    if (asset.storage.byteLength !== undefined && asset.storage.byteLength !== matched.file.byteLength) {
      issues.push({
        code: 'ASSET_BYTELENGTH_MISMATCH',
        severity: 'error',
        path: matched.file.path,
        message: `Asset "${asset.id}@${asset.version}" byteLength disagrees with verified file "${matched.file.path}"`,
      })
      continue
    }

    // Validate against registered Data Contract when available (JSON, NDJSON, CSV, Parquet)
    if (input.catalog !== undefined && asset.contractRef !== undefined) {
      const contractRecord = input.catalog.getContract(asset.contractRef)
      if (contractRecord !== undefined) {
        try {
          const rows = await extractRecordsForContract(
            matched.bytes,
            asset.storage.format,
            contractRecord.contract,
          )
          if (rows !== undefined) {
            const contractResult = validateRecordsAgainstContract(rows, contractRecord.contract)
            if (!contractResult.passed) {
              issues.push({
                code: 'DATA_CONTRACT_FAILED',
                severity: 'error',
                path: matched.file.path,
                message: `Asset "${asset.id}@${asset.version}" failed Data Contract "${contractRecord.contractId}" (${contractResult.errorCount} error(s))`,
              })
              continue
            }
          }
        } catch (error: unknown) {
          issues.push({
            code: 'DATA_CONTRACT_PARSE_ERROR',
            severity: 'error',
            path: matched.file.path,
            message: `Could not validate "${matched.file.path}" against contract "${asset.contractRef}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          })
          continue
        }
      }
    }

    verifiedAssetBindings.push({ asset, file: matched.file })
  }

  const hasErrors = issues.some(issue => issue.severity === 'error')
  const verified = !hasErrors && verifiedFiles.length > 0 && verifiedAssetBindings.length === manifest.assets.length

  const report = computeVerificationReportSchema.parse({
    verified,
    manifestSchemaVersion: manifest.schemaVersion,
    verifiedFileCount: verifiedFiles.length,
    verifiedAssetCount: verifiedAssetBindings.length,
    ...(manifest.qualitySummary !== undefined ? { qualitySummary: manifest.qualitySummary } : {}),
    issues,
    verifiedAt,
  })

  return {
    verified,
    report,
    manifestSchemaVersion: manifest.schemaVersion,
    verifiedFiles,
    verifiedAssetBindings,
    lineageEdges: manifest.lineageEdges,
    ...(manifest.qualitySummary !== undefined ? { qualitySummary: manifest.qualitySummary } : {}),
  }
}
