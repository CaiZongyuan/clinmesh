import { execFile } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  clinMeshAssetManifestSchema,
  packKindSchema,
  safeRelativePosixPathSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
  type ClinMeshAssetManifest,
} from '@clinmesh/contracts/data-foundation'
import type { CatalogAssetRecord, CatalogLineageEdge, DataCatalogStore } from './catalog.ts'
import {
  assertSafeStorageKey,
  computeFileSha256AndSize,
  contentAddressedBlobKey,
  type BlobStorePort,
} from './storage.ts'

export const externalRecipeRuntimeSchema = z.enum([
  'builtin-typescript',
  'python',
  'node',
  'external-cli',
])

export const externalRecipeManifestSchema = z.object({
  schemaVersion: z.literal('clinmesh.recipe.v1'),
  id: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  runtime: externalRecipeRuntimeSchema,
  command: z.string().min(1).max(512).optional(),
  args: z.array(z.string().max(1_024)).max(64).optional(),
  entryPoint: safeRelativePosixPathSchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  envAllowlist: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).max(64).optional(),
  inputs: z.array(z.record(z.string(), z.unknown())).optional(),
  viewDefinitions: z.array(safeRelativePosixPathSchema).optional(),
  outputs: z.array(z.object({
    layer: z.enum(['bronze', 'silver', 'gold']),
    packKind: packKindSchema,
    format: z.string().min(1).max(128),
    description: z.string().max(2_000).optional(),
  }).strict()).optional(),
}).strict()

export const externalRecipeRequestSchema = z.object({
  recipeId: safeSingleSegmentIdSchema,
  recipeVersion: safeSingleSegmentVersionSchema.optional(),
  sourcesFile: z.string().min(1).max(2_000),
  outputDir: z.string().min(1).max(2_000),
  parameters: z.record(z.string(), z.unknown()).default({}),
  envAllowlist: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).max(64).default([]),
  timeoutMs: z.number().int().min(500).max(600_000).default(30_000),
}).strict()

export const externalRecipeOutputFileSchema = z.object({
  path: safeRelativePosixPathSchema,
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  layer: z.enum(['bronze', 'silver', 'gold']),
  mediaType: z.string().min(1).max(256).optional(),
}).strict()

export const externalRecipeLineageEdgeSchema = z.object({
  parentAssetId: safeSingleSegmentIdSchema,
  parentVersion: safeSingleSegmentVersionSchema.optional(),
  childAssetId: safeSingleSegmentIdSchema,
  childVersion: safeSingleSegmentVersionSchema,
  snapshotId: z.string().min(1).max(256).optional(),
}).strict()

export const externalRecipeQualitySummarySchema = z.object({
  passed: z.boolean(),
  recordCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  notes: z.string().max(2_000).optional(),
}).strict()

export const externalRecipeOutputManifestSchema = z.object({
  schemaVersion: z.literal('clinmesh.recipe-output.v1'),
  recipeId: safeSingleSegmentIdSchema,
  recipeVersion: safeSingleSegmentVersionSchema,
  assets: z.array(clinMeshAssetManifestSchema).min(1),
  files: z.array(externalRecipeOutputFileSchema).min(1),
  lineageEdges: z.array(externalRecipeLineageEdgeSchema).default([]),
  qualitySummary: externalRecipeQualitySummarySchema.optional(),
}).strict()

export type ExternalRecipeManifest = z.infer<typeof externalRecipeManifestSchema>
export type ExternalRecipeRequest = z.input<typeof externalRecipeRequestSchema>
export type ExternalRecipeOutputFile = z.infer<typeof externalRecipeOutputFileSchema>
export type ExternalRecipeLineageEdge = z.infer<typeof externalRecipeLineageEdgeSchema>
export type ExternalRecipeOutputManifest = z.infer<typeof externalRecipeOutputManifestSchema>

export type ExternalRecipeErrorCode =
  | 'RECIPE_COMMAND_INVALID'
  | 'RECIPE_EXECUTION_FAILED'
  | 'RECIPE_TIMEOUT'
  | 'RECIPE_OUTPUT_MISSING'
  | 'RECIPE_MANIFEST_INVALID'
  | 'RECIPE_PATH_ESCAPE'
  | 'RECIPE_FILE_SHA256_MISMATCH'
  | 'RECIPE_QUALITY_GATE_FAILED'

export class ExternalRecipeError extends Error {
  readonly code: ExternalRecipeErrorCode
  readonly exitCode?: number
  readonly stderr?: string

  constructor(
    code: ExternalRecipeErrorCode,
    message: string,
    details?: { readonly exitCode?: number; readonly stderr?: string; readonly cause?: unknown },
  ) {
    super(message, details?.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ExternalRecipeError'
    this.code = code
    if (details?.exitCode !== undefined) this.exitCode = details.exitCode
    if (details?.stderr !== undefined) this.stderr = details.stderr
  }
}

export interface RunExternalRecipeOptions {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly request: ExternalRecipeRequest
  readonly blobStore: BlobStorePort
  readonly catalog: DataCatalogStore
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
}

export interface ExternalRecipeRunResult {
  readonly recipeId: string
  readonly recipeVersion: string
  readonly exitCode: 0
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly outputManifest: ExternalRecipeOutputManifest
  readonly ingestedBlobs: readonly {
    readonly path: string
    readonly blobKey: string
    readonly sha256: string
    readonly byteLength: number
    readonly layer: 'bronze' | 'silver' | 'gold'
  }[]
  readonly registeredAssets: readonly CatalogAssetRecord[]
  readonly recordedLineageEdges: readonly CatalogLineageEdge[]
}

const BASE_SYSTEM_ENV_KEYS = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'PATHEXT',
  'LANG',
] as const

function buildSanitizedChildEnv(
  allowlist: readonly string[],
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of BASE_SYSTEM_ENV_KEYS) {
    const val = sourceEnv[key]
    if (val !== undefined) env[key] = val
  }
  for (const key of allowlist) {
    const val = sourceEnv[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

function resolveContainedOutputFile(outputDir: string, relPosix: string): string {
  const safeKey = assertSafeStorageKey(relPosix)
  const absRoot = resolve(outputDir)
  const realRoot = realpathSync(absRoot)
  const segments = safeKey.split('/')

  // Walk every path segment from absRoot down to target, rejecting ANY symlink or NTFS junction.
  let cursor = absRoot
  for (let idx = 0; idx < segments.length; idx += 1) {
    cursor = resolve(cursor, segments[idx]!)
    const isFinal = idx === segments.length - 1
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(cursor)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new ExternalRecipeError(
          'RECIPE_OUTPUT_MISSING',
          `Emitted recipe file "${relPosix}" does not exist inside outputDir`,
        )
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      throw new ExternalRecipeError(
        'RECIPE_PATH_ESCAPE',
        `Emitted recipe file "${relPosix}" traverses forbidden symlink or junction at "${segments.slice(0, idx + 1).join('/')}"`,
      )
    }
    if (!isFinal && !stat.isDirectory()) {
      throw new ExternalRecipeError(
        'RECIPE_PATH_ESCAPE',
        `Emitted recipe file "${relPosix}" contains non-directory intermediate segment "${segments.slice(0, idx + 1).join('/')}"`,
      )
    }
    if (isFinal && !stat.isFile()) {
      throw new ExternalRecipeError(
        'RECIPE_PATH_ESCAPE',
        `Emitted recipe file "${relPosix}" must be a regular non-symlink file`,
      )
    }
  }

  const relLogical = relative(absRoot, cursor)
  if (relLogical.length === 0 || relLogical.startsWith('..') || isAbsolute(relLogical)) {
    throw new ExternalRecipeError(
      'RECIPE_PATH_ESCAPE',
      `Emitted recipe file "${relPosix}" escapes outputDir "${absRoot}"`,
    )
  }

  const realTarget = realpathSync(cursor)
  const relReal = relative(realRoot, realTarget)
  if (relReal.length === 0 || relReal.startsWith('..') || isAbsolute(relReal)) {
    throw new ExternalRecipeError(
      'RECIPE_PATH_ESCAPE',
      `Emitted recipe file "${relPosix}" resolves outside outputDir "${realRoot}"`,
    )
  }
  return realTarget
}

function execFileNoShell(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env: Record<string, string>
    readonly timeoutMs: number
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      [...args],
      {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const killedByTimeout = (error as NodeJS.ErrnoException & { killed?: boolean; signal?: string }).killed === true
            || (error as NodeJS.ErrnoException & { signal?: string }).signal === 'SIGTERM'
          if (killedByTimeout) {
            rejectPromise(
              new ExternalRecipeError(
                'RECIPE_TIMEOUT',
                `External recipe runner timed out after ${options.timeoutMs}ms`,
                { stderr, cause: error },
              ),
            )
            return
          }
          const code = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : 1
          rejectPromise(
            new ExternalRecipeError(
              'RECIPE_EXECUTION_FAILED',
              `External recipe runner exited with code ${code}: ${stderr.trim() || error.message}`,
              { exitCode: code, stderr, cause: error },
            ),
          )
          return
        }
        resolvePromise({ stdout, stderr })
      },
    )
  })
}

/**
 * Executes an external CLI/Python/Node data recipe under the ClinMesh Recipe
 * Runner Protocol (`shell: false`, sanitized env allowlist, timeout), then
 * strictly verifies every emitted `clinmesh.asset.v1` manifest (including
 * mandatory `Data Classification` & `De-identification Attestation`) and every
 * emitted file SHA-256 BEFORE ingesting into `BlobStorePort` & `DataCatalogStore`.
 */
export async function runExternalRecipe(
  options: RunExternalRecipeOptions,
): Promise<ExternalRecipeRunResult> {
  if (options.command.trim().length === 0 || options.command.includes('\0')) {
    throw new ExternalRecipeError('RECIPE_COMMAND_INVALID', 'External recipe command must be a non-empty executable path')
  }
  const req = externalRecipeRequestSchema.parse(options.request)
  const sourcesFile = resolve(req.sourcesFile)
  const outputDir = resolve(req.outputDir)
  if (!existsSync(sourcesFile)) {
    throw new ExternalRecipeError('RECIPE_OUTPUT_MISSING', `Recipe sources file not found: "${sourcesFile}"`)
  }
  await mkdir(outputDir, { recursive: true })

  const paramsFile = resolve(outputDir, '.recipe-params.json')
  await writeFile(paramsFile, `${JSON.stringify(req.parameters, null, 2)}\n`, 'utf8')

  const childArgs = [
    ...(options.args ?? []),
    '--recipe-id',
    req.recipeId,
    ...(req.recipeVersion !== undefined ? ['--recipe-version', req.recipeVersion] : []),
    '--sources',
    sourcesFile,
    '--output-dir',
    outputDir,
    '--params-file',
    paramsFile,
  ]
  const childEnv = buildSanitizedChildEnv(req.envAllowlist, options.sourceEnv ?? process.env)

  const startedAt = Date.now()
  const { stdout, stderr } = await execFileNoShell(options.command, childArgs, {
    ...(options.cwd === undefined ? {} : { cwd: resolve(options.cwd) }),
    env: childEnv,
    timeoutMs: req.timeoutMs,
  })
  const durationMs = Math.max(0, Date.now() - startedAt)

  const outputManifestPath = resolveContainedOutputFile(outputDir, 'recipe-output.json')

  let outputManifest: ExternalRecipeOutputManifest
  try {
    const rawText = await readFile(outputManifestPath, 'utf8')
    outputManifest = externalRecipeOutputManifestSchema.parse(JSON.parse(rawText))
  } catch (error: unknown) {
    throw new ExternalRecipeError(
      'RECIPE_MANIFEST_INVALID',
      `External recipe "${req.recipeId}" emitted an invalid recipe-output.json or clinmesh.asset.v1 manifest: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    )
  }

  if (outputManifest.recipeId !== req.recipeId) {
    throw new ExternalRecipeError(
      'RECIPE_MANIFEST_INVALID',
      `External recipe output recipeId "${outputManifest.recipeId}" does not match requested "${req.recipeId}"`,
    )
  }

  if (outputManifest.qualitySummary?.passed === false) {
    throw new ExternalRecipeError(
      'RECIPE_QUALITY_GATE_FAILED',
      `External recipe "${req.recipeId}" reported quality gate failure (${outputManifest.qualitySummary.errorCount} error(s))`,
    )
  }

  // Phase 1 (Fail-Closed Verification): verify ALL files on disk & digests BEFORE any write.
  const verifiedFiles: {
    readonly file: ExternalRecipeOutputFile
    readonly absPath: string
    readonly bytes: Uint8Array
  }[] = []
  const verifiedBySha = new Map<string, ExternalRecipeOutputFile>()
  const verifiedByPath = new Map<string, ExternalRecipeOutputFile>()

  for (const file of outputManifest.files) {
    const absPath = resolveContainedOutputFile(outputDir, file.path)
    const actual = await computeFileSha256AndSize(absPath)
    if (actual.sha256 !== file.sha256 || actual.byteLength !== file.byteLength) {
      throw new ExternalRecipeError(
        'RECIPE_FILE_SHA256_MISMATCH',
        `Emitted file "${file.path}" failed integrity verification (expected ${file.sha256}/${file.byteLength}B, actual ${actual.sha256}/${actual.byteLength}B)`,
      )
    }
    const buf = await readFile(absPath)
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    verifiedFiles.push({ file, absPath, bytes })
    verifiedBySha.set(file.sha256, file)
    verifiedByPath.set(file.path, file)
  }

  // Fail closed: EVERY declared asset MUST resolve to a verified emitted file and never retain an unverified external URI.
  const verifiedAssetBindings: {
    readonly asset: ClinMeshAssetManifest
    readonly file: ExternalRecipeOutputFile
  }[] = []

  for (const asset of outputManifest.assets) {
    let matchedFile: ExternalRecipeOutputFile | undefined

    if (asset.storage.uri.includes('://')) {
      if (!asset.storage.uri.startsWith('blob://')) {
        throw new ExternalRecipeError(
          'RECIPE_MANIFEST_INVALID',
          `Asset "${asset.id}@${asset.version}" declares unverified storage URI "${asset.storage.uri}"`,
        )
      }
      const declaredKey = asset.storage.uri.slice('blob://'.length)
      const matchedByKey = [...verifiedBySha.values()].find(
        candidate => contentAddressedBlobKey(candidate.sha256) === declaredKey,
      )
      if (matchedByKey === undefined) {
        throw new ExternalRecipeError(
          'RECIPE_MANIFEST_INVALID',
          `Asset "${asset.id}@${asset.version}" blob:// URI "${asset.storage.uri}" does not match any verified emitted file`,
        )
      }
      matchedFile = matchedByKey
    } else {
      const normalizedUri = asset.storage.uri.replace(/^\.\//, '')
      const matchedByPath = verifiedByPath.get(normalizedUri)
      if (matchedByPath === undefined) {
        throw new ExternalRecipeError(
          'RECIPE_MANIFEST_INVALID',
          `Asset "${asset.id}@${asset.version}" references relative file "${asset.storage.uri}" not listed in verified emitted files`,
        )
      }
      matchedFile = matchedByPath
    }

    if (asset.storage.sha256 !== undefined && asset.storage.sha256 !== matchedFile.sha256) {
      throw new ExternalRecipeError(
        'RECIPE_FILE_SHA256_MISMATCH',
        `Asset "${asset.id}@${asset.version}" sha256 disagrees with verified file "${matchedFile.path}"`,
      )
    }
    if (asset.storage.byteLength !== undefined && asset.storage.byteLength !== matchedFile.byteLength) {
      throw new ExternalRecipeError(
        'RECIPE_FILE_SHA256_MISMATCH',
        `Asset "${asset.id}@${asset.version}" byteLength disagrees with verified file "${matchedFile.path}"`,
      )
    }

    verifiedAssetBindings.push({ asset, file: matchedFile })
  }

  // Phase 2 (Commit): ingest verified blobs into BlobStorePort and register assets + lineage.
  const ingestedBlobs: {
    readonly path: string
    readonly blobKey: string
    readonly sha256: string
    readonly byteLength: number
    readonly layer: 'bronze' | 'silver' | 'gold'
  }[] = []

  for (const item of verifiedFiles) {
    const blobKey = contentAddressedBlobKey(item.file.sha256)
    const existing = await options.blobStore.head(blobKey)
    if (existing === undefined) {
      await options.blobStore.put(blobKey, item.bytes, {
        ...(item.file.mediaType !== undefined ? { contentType: item.file.mediaType } : {}),
        expectedSha256: item.file.sha256,
      })
    }
    ingestedBlobs.push({
      path: item.file.path,
      blobKey,
      sha256: item.file.sha256,
      byteLength: item.file.byteLength,
      layer: item.file.layer,
    })
  }

  const registeredAssets: CatalogAssetRecord[] = []
  for (const { asset, file } of verifiedAssetBindings) {
    const normalizedAsset: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
      ...asset,
      storage: {
        ...asset.storage,
        uri: `blob://${contentAddressedBlobKey(file.sha256)}`,
        sha256: file.sha256,
        byteLength: file.byteLength,
      },
    })
    registeredAssets.push(options.catalog.registerAsset(normalizedAsset))
  }

  const recordedLineageEdges: CatalogLineageEdge[] = []
  for (const edge of outputManifest.lineageEdges) {
    recordedLineageEdges.push(
      options.catalog.recordLineageEdge({
        parentAssetId: edge.parentAssetId,
        ...(edge.parentVersion !== undefined ? { parentVersion: edge.parentVersion } : {}),
        childAssetId: edge.childAssetId,
        childVersion: edge.childVersion,
        recipeId: outputManifest.recipeId,
        recipeVersion: outputManifest.recipeVersion,
        ...(edge.snapshotId !== undefined ? { snapshotId: edge.snapshotId } : {}),
      }),
    )
  }

  return {
    recipeId: outputManifest.recipeId,
    recipeVersion: outputManifest.recipeVersion,
    exitCode: 0,
    stdout,
    stderr,
    durationMs,
    outputManifest,
    ingestedBlobs,
    registeredAssets,
    recordedLineageEdges,
  }
}
