import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  ExternalRecipeError,
  externalRecipeManifestSchema,
  runExternalRecipe,
} from '../src/recipe-runner.ts'
import { LocalFsBlobStore } from '../src/storage.ts'

const tempDirs: string[] = []
const openCatalogs: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openCatalogs.length > 0) {
    try {
      openCatalogs.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MOCK_RECIPE_SCRIPT = `
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const getArg = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}
const outputDir = getArg('--output-dir')
const paramsFile = getArg('--params-file')
const recipeId = getArg('--recipe-id')
const params = JSON.parse(readFileSync(paramsFile, 'utf8'))

if (params.mode === 'hang') {
  setTimeout(() => {}, 60_000)
} else {
  const payload = JSON.stringify({
    envAllowed: process.env.ALLOWED_RECIPE_FLAG ?? null,
    envLeakedSecret: process.env.SUPER_SECRET_TOKEN ?? null,
    records: [{ id: 'rec-1', code: 'I10' }],
  })
  const relPath = 'bronze/cohort.json'
  if (params.mode === 'dir-junction') {
    const outsideDir = params.outsideDir
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'cohort.json'), payload, 'utf8')
    symlinkSync(outsideDir, join(outputDir, 'bronze'), process.platform === 'win32' ? 'junction' : 'dir')
  } else {
    mkdirSync(join(outputDir, 'bronze'), { recursive: true })
    writeFileSync(join(outputDir, relPath), payload, 'utf8')
  }
  const sha = createHash('sha256').update(payload, 'utf8').digest('hex')
  const reportedSha = params.mode === 'tamper-sha' ? '0'.repeat(64) : sha

  const storage = params.mode === 'file-uri-no-sha'
    ? { format: 'json', uri: 'file:///etc/passwd' }
    : params.mode === 'unverified-blob-uri'
      ? { format: 'json', uri: 'blob://sha256/00/' + '0'.repeat(64) }
      : params.mode === 'relative-uri-no-sha'
        ? { format: 'json', uri: relPath }
        : {
            format: 'json',
            uri: relPath,
            sha256: reportedSha,
            byteLength: Buffer.byteLength(payload, 'utf8'),
          }

  const asset = {
    schemaVersion: 'clinmesh.asset.v1',
    id: params.assetId ?? 'ext-cohort-01',
    version: '1.0.0',
    category: 'clinical',
    packKind: 'dataset-package',
    title: 'External Recipe Output',
    classification: params.mode === 'missing-attestation' ? 'controlled-deidentified' : 'public-deidentified',
    origin: params.mode === 'missing-attestation' ? 'deidentified-real' : 'open-dataset',
    source: { publisher: 'External Pipeline', sourceId: 'ext-1' },
    license: { id: 'CC0-1.0', redistribution: true },
    ...(params.mode === 'missing-attestation'
      ? {}
      : {
          deidentification: {
            attestedBy: 'Pipeline Reviewer',
            attestedAt: '2026-12-01T08:00:00Z',
            method: 'Safe Harbor',
            noDirectIdentifiers: true,
          },
        }),
    storage,
    createdAt: '2026-12-01T08:00:00Z',
  }

  const output = {
    schemaVersion: 'clinmesh.recipe-output.v1',
    recipeId,
    recipeVersion: '1.0.0',
    assets: [asset],
    files: [
      {
        path: params.mode === 'path-escape' ? '../escape.json' : relPath,
        sha256: reportedSha,
        byteLength: Buffer.byteLength(payload, 'utf8'),
        layer: 'bronze',
        mediaType: 'application/json',
      },
    ],
    lineageEdges: [
      {
        parentAssetId: 'raw-source-feed',
        parentVersion: '2026-01',
        childAssetId: params.assetId ?? 'ext-cohort-01',
        childVersion: '1.0.0',
      },
    ],
    qualitySummary: {
      passed: params.mode !== 'quality-fail',
      recordCount: 1,
      errorCount: params.mode === 'quality-fail' ? 1 : 0,
      warningCount: 0,
    },
  }
  writeFileSync(join(outputDir, 'recipe-output.json'), JSON.stringify(output, null, 2), 'utf8')
}
`

describe('External Recipe Runner Protocol (zero Python required in tests)', () => {
  it('validates recipe manifest schema, executes runner with shell:false + env allowlist, verifies SHA-256, and ingests into BlobStore + Catalog', async () => {
    const root = makeTempDir('clinmesh-recipe-ok-')
    const scriptPath = join(root, 'mock-recipe.mjs')
    const sourcesFile = join(root, 'sources.json')
    const outputDir = join(root, 'out')
    writeFileSync(scriptPath, MOCK_RECIPE_SCRIPT, 'utf8')
    writeFileSync(sourcesFile, JSON.stringify({ sources: [] }), 'utf8')

    const manifest = externalRecipeManifestSchema.parse({
      schemaVersion: 'clinmesh.recipe.v1',
      id: 'mock-python-protocol-recipe',
      version: '1.0.0',
      title: 'Mock External Recipe',
      runtime: 'node',
      command: process.execPath,
      args: [scriptPath],
      envAllowlist: ['ALLOWED_RECIPE_FLAG'],
    })
    expect(manifest.id).toBe('mock-python-protocol-recipe')

    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    const result = await runExternalRecipe({
      command: process.execPath,
      args: [scriptPath],
      request: {
        recipeId: 'mock-python-protocol-recipe',
        recipeVersion: '1.0.0',
        sourcesFile,
        outputDir,
        parameters: { mode: 'ok' },
        envAllowlist: ['ALLOWED_RECIPE_FLAG'],
      },
      sourceEnv: {
        ...process.env,
        ALLOWED_RECIPE_FLAG: 'enabled-42',
        SUPER_SECRET_TOKEN: 'must-never-leak-to-child',
      },
      blobStore,
      catalog,
    })

    expect(result.exitCode).toBe(0)
    expect(result.ingestedBlobs).toHaveLength(1)
    expect(result.registeredAssets).toHaveLength(1)
    expect(result.recordedLineageEdges).toHaveLength(1)

    // Verify child saw ONLY allowlisted env var and NOT unlisted secrets
    const ingestedBytes = await blobStore.get(result.ingestedBlobs[0]!.blobKey)
    const parsedPayload = JSON.parse(Buffer.from(ingestedBytes).toString('utf8')) as {
      envAllowed: string | null
      envLeakedSecret: string | null
    }
    expect(parsedPayload.envAllowed).toBe('enabled-42')
    expect(parsedPayload.envLeakedSecret).toBeNull()

    // Verify catalog asset & lineage registered cleanly
    expect(catalog.getAsset('ext-cohort-01', '1.0.0')).toBeDefined()
    expect(catalog.getUpstreamLineage('ext-cohort-01').nodes).toEqual(['raw-source-feed'])
  })

  it('fails closed on missing de-identification attestation, tampered SHA-256, path escape, quality gate failure, and timeout with zero partial writes', async () => {
    const root = makeTempDir('clinmesh-recipe-fail-')
    const scriptPath = join(root, 'mock-recipe.mjs')
    const sourcesFile = join(root, 'sources.json')
    writeFileSync(scriptPath, MOCK_RECIPE_SCRIPT, 'utf8')
    writeFileSync(sourcesFile, JSON.stringify({ sources: [] }), 'utf8')

    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    // 1. Missing de-identification attestation
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-attest',
          sourcesFile,
          outputDir: join(root, 'out-attest'),
          parameters: { mode: 'missing-attestation' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_MANIFEST_INVALID',
    } satisfies Partial<ExternalRecipeError>)

    // 2. Tampered SHA-256
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-sha',
          sourcesFile,
          outputDir: join(root, 'out-sha'),
          parameters: { mode: 'tamper-sha' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_FILE_SHA256_MISMATCH',
    } satisfies Partial<ExternalRecipeError>)

    // 3. Path traversal in emitted file list
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-escape',
          sourcesFile,
          outputDir: join(root, 'out-escape'),
          parameters: { mode: 'path-escape' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_MANIFEST_INVALID',
    } satisfies Partial<ExternalRecipeError>)

    // 4. Quality gate failure
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-quality',
          sourcesFile,
          outputDir: join(root, 'out-quality'),
          parameters: { mode: 'quality-fail' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_QUALITY_GATE_FAILED',
    } satisfies Partial<ExternalRecipeError>)

    // 5. Timeout enforcement
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-timeout',
          sourcesFile,
          outputDir: join(root, 'out-timeout'),
          parameters: { mode: 'hang' },
          timeoutMs: 500,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_TIMEOUT',
    } satisfies Partial<ExternalRecipeError>)

    // ZERO partial writes leaked into BlobStorePort or DataCatalogStore across all 5 rejections!
    expect(await blobStore.list()).toEqual([])
    expect(catalog.listAssets()).toEqual([])
  })

  it('rejects intermediate directory symlink/junction escapes and unverified storage URIs, and normalizes relative storage.uri without sha256 to blob://', async () => {
    const root = makeTempDir('clinmesh-recipe-hardening-')
    const scriptPath = join(root, 'mock-recipe.mjs')
    const sourcesFile = join(root, 'sources.json')
    writeFileSync(scriptPath, MOCK_RECIPE_SCRIPT, 'utf8')
    writeFileSync(sourcesFile, JSON.stringify({ sources: [] }), 'utf8')

    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    // 1. Intermediate directory symlink/NTFS junction pointing to outside file with matching SHA-256 -> RECIPE_PATH_ESCAPE
    const outsideDir = join(root, 'outside-secret-dir')
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-junction',
          sourcesFile,
          outputDir: join(root, 'out-junction'),
          parameters: { mode: 'dir-junction', outsideDir },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_PATH_ESCAPE',
    } satisfies Partial<ExternalRecipeError>)

    // 2. Unverified file:// URI without sha256 -> RECIPE_MANIFEST_INVALID
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-file-uri',
          sourcesFile,
          outputDir: join(root, 'out-file-uri'),
          parameters: { mode: 'file-uri-no-sha' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_MANIFEST_INVALID',
    } satisfies Partial<ExternalRecipeError>)

    // 3. Unverified blob:// URI -> RECIPE_MANIFEST_INVALID
    await expect(
      runExternalRecipe({
        command: process.execPath,
        args: [scriptPath],
        request: {
          recipeId: 'fail-blob-uri',
          sourcesFile,
          outputDir: join(root, 'out-blob-uri'),
          parameters: { mode: 'unverified-blob-uri' },
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'ExternalRecipeError',
      code: 'RECIPE_MANIFEST_INVALID',
    } satisfies Partial<ExternalRecipeError>)

    // ZERO writes across all 3 rejections
    expect(await blobStore.list()).toEqual([])
    expect(catalog.listAssets()).toEqual([])

    // 4. Relative storage.uri WITHOUT sha256/byteLength resolves cleanly via verified file and normalizes to blob://sha256/...
    const normalizedResult = await runExternalRecipe({
      command: process.execPath,
      args: [scriptPath],
      request: {
        recipeId: 'ok-relative-no-sha',
        sourcesFile,
        outputDir: join(root, 'out-relative-no-sha'),
        parameters: { mode: 'relative-uri-no-sha', assetId: 'ext-cohort-normalized' },
      },
      blobStore,
      catalog,
    })
    expect(normalizedResult.registeredAssets).toHaveLength(1)
    const registered = catalog.getAsset('ext-cohort-normalized', '1.0.0')
    expect(registered).toBeDefined()
    const ingested = normalizedResult.ingestedBlobs[0]!
    expect(registered?.manifest.storage).toEqual({
      format: 'json',
      uri: `blob://${ingested.blobKey}`,
      sha256: ingested.sha256,
      byteLength: ingested.byteLength,
    })
  })
})
