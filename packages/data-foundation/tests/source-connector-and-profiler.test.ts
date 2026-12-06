import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http, { type RequestOptions as HttpRequestOptions } from 'node:http'
import https, { type RequestOptions as HttpsRequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dataSourceConfigSchema, s3DataSourceInputSchema, upsertDataSourceRequestSchema } from '@clinmesh/contracts/data-sources'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import { DataProfilerError, profileDatasetFile } from '../src/data-profiler.ts'
import { withDuckDbConnection } from '../src/lakehouse/duckdb-loader.ts'
import { externalRecipeManifestSchema, runExternalRecipe } from '../src/recipe-runner.ts'
import { RemoteCredentialStore } from '../src/secrets.ts'
import {
  DataSourceConnector,
  DataSourceConnectorError,
  assertSafeRemoteUrl,
  buildHuggingFaceDatasetResolveUrl,
  dataSourceCredentialKey,
  isPrivateOrReservedIpAddress,
  type DnsLookupFn,
} from '../src/source-connector.ts'
import { LocalFsBlobStore, computeSha256Hex } from '../src/storage.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '../../..')

const tempDirs: string[] = []
const openCatalogs: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackCatalog(catalog: DataCatalogStore): DataCatalogStore {
  openCatalogs.push(catalog)
  return catalog
}

function resolvePythonExecutable(): string {
  try {
    const found = execFileSync('uv', ['python', 'find'], { encoding: 'utf8', windowsHide: true }).trim()
    if (found.length > 0) return found
  } catch {
    // Fallback to python3/python if uv is unavailable
  }
  for (const candidate of ['python3', 'python']) {
    try {
      const out = execFileSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true })
      if (out.includes('Python 3')) return candidate
    } catch {
      // Try next candidate
    }
  }
  throw new Error('Python 3 interpreter not found for recipe tests')
}

const publicDnsLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }]

afterEach(() => {
  while (openCatalogs.length > 0) {
    try {
      openCatalogs.pop()!.close()
    } catch {
      // Already closed
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DataCatalogStore migration 0003 (data_source_config & dataset_profile_snapshot)', () => {
  it('supports non-secret data source CRUD and rejects raw secret injection', () => {
    const dir = makeTempDir('clinmesh-m2a-catalog-')
    const catalog = trackCatalog(openDataCatalogStore({ databasePath: join(dir, 'catalog.sqlite') }))

    expect(catalog.getAppliedMigrations()).toContain('0003_data_sources_and_profiles')

    const created = catalog.upsertDataSource(
      {
        sourceId: 'hf-open-med',
        title: 'HuggingFace Open Med',
        kind: 'huggingface',
        repoId: 'zhengyun21/PMC-Patients',
        revision: 'main',
        defaultFilePath: 'PMC-patients.json',
      },
      { hasCredentials: true, now: '2026-12-06T01:00:00.000Z' },
    )

    expect(created.hasCredentials).toBe(true)
    expect(created.createdAt).toBe('2026-12-06T01:00:00.000Z')
    expect(dataSourceConfigSchema.parse(created).sourceId).toBe('hf-open-med')

    const updated = catalog.upsertDataSource(
      {
        sourceId: 'hf-open-med',
        title: 'HuggingFace Open Med Updated',
        kind: 'huggingface',
        repoId: 'zhengyun21/PMC-Patients',
        revision: 'main',
      },
      { now: '2026-12-06T02:00:00.000Z' },
    )
    expect(updated.createdAt).toBe('2026-12-06T01:00:00.000Z')
    expect(updated.updatedAt).toBe('2026-12-06T02:00:00.000Z')
    expect(updated.hasCredentials).toBe(true)

    expect(catalog.listDataSources({ kind: 'huggingface' })).toHaveLength(1)
    expect(catalog.listDataSources({ kind: 's3' })).toHaveLength(0)

    // Strict schema rejects raw secret keys inside source config
    expect(() =>
      upsertDataSourceRequestSchema.parse({
        source: {
          sourceId: 'bad-hf',
          title: 'Bad HF',
          kind: 'huggingface',
          repoId: 'org/repo',
          token: 'hf_raw_secret_should_never_be_in_source',
        },
      }),
    ).toThrow()

    expect(catalog.deleteDataSource('hf-open-med')).toBe(true)
    expect(catalog.getDataSource('hf-open-med')).toBeUndefined()
  })
})

describe('DataSourceConnector (all 5 modes + security invariants)', () => {
  it('syncs local files safely, blocks symlink/junction escapes, path traversal, and Operational SQLite files', async () => {
    const root = makeTempDir('clinmesh-m2a-local-')
    const allowedDir = join(root, 'allowed')
    const outsideDir = join(root, 'outside')
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const csvPath = join(allowedDir, 'cohort.csv')
    const csvBody = 'patient_id,age,egfr\n1,64,58.2\n2,71,44.7\n'
    writeFileSync(csvPath, csvBody, 'utf8')
    writeFileSync(join(outsideDir, 'secret.csv'), 'secret,1\n', 'utf8')
    writeFileSync(join(allowedDir, 'clinmesh.sqlite'), 'SQLite format 3\0', 'utf8')
    writeFileSync(join(allowedDir, 'clinmesh.sqlite-wal'), 'wal-bytes', 'utf8')
    writeFileSync(join(allowedDir, 'clinmesh.sqlite-shm'), 'shm-bytes', 'utf8')

    // Directory junction (works unprivileged on Windows and as directory symlink on POSIX)
    const linkDir = join(allowedDir, 'escaped-link')
    symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const catalog = trackCatalog(openDataCatalogStore({ databasePath: ':memory:' }))
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const connector = new DataSourceConnector({
      blobStore,
      catalog,
      allowedLocalRoots: [allowedDir],
      dnsLookup: publicDnsLookup,
    })

    const localSource = catalog.upsertDataSource({
      sourceId: 'local-incoming',
      title: 'Local Incoming Datasets',
      kind: 'local',
      rootDir: allowedDir,
    })

    const result = await connector.syncSource(localSource, {
      assetId: 'local-ckd-sample',
      version: '1.0.0',
      title: 'Local CKD Sample',
      relativePath: 'cohort.csv',
      classification: 'synthetic',
      origin: 'authored-synthetic',
    })

    expect(result.sha256).toBe(computeSha256Hex(csvBody))
    expect(result.format).toBe('csv')
    expect(await blobStore.verifySha256(result.blobKey, result.sha256)).toBe(true)
    expect(catalog.getAsset('local-ckd-sample', '1.0.0')?.manifest.storage.sha256).toBe(result.sha256)

    // Symlink / NTFS junction escape MUST be rejected
    await expect(
      connector.syncSource(localSource, {
        assetId: 'escaped-asset',
        version: '1.0.0',
        title: 'Escaped',
        relativePath: 'escaped-link/secret.csv',
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_SYMLINK_FORBIDDEN' })

    // Direct rootDir outside allowedLocalRoots MUST be rejected
    const outsideSource = catalog.upsertDataSource({
      sourceId: 'outside-src',
      title: 'Outside',
      kind: 'local',
      rootDir: outsideDir,
    })
    await expect(
      connector.syncSource(outsideSource, {
        assetId: 'outside-asset',
        version: '1.0.0',
        title: 'Outside',
        relativePath: 'secret.csv',
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_PATH_ESCAPE' })

    // Operational SQLite + -wal + -shm MUST all be rejected
    for (const dbFile of ['clinmesh.sqlite', 'clinmesh.sqlite-wal', 'clinmesh.sqlite-shm']) {
      await expect(
        connector.syncSource(localSource, {
          assetId: `db-${dbFile}`,
          version: '1.0.0',
          title: 'Forbidden DB',
          relativePath: dbFile,
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_SQLITE_FORBIDDEN' })
    }

    // Stat-before-read & defaultMaxBytes clamping: oversized local file fails even when caller passes larger req.maxBytes
    const bigFile = join(allowedDir, 'oversized-local.csv')
    writeFileSync(bigFile, 'x'.repeat(2_048), 'utf8')
    const tightConnector = new DataSourceConnector({
      blobStore,
      catalog,
      allowedLocalRoots: [allowedDir],
      dnsLookup: publicDnsLookup,
      defaultMaxBytes: 512,
    })
    await expect(
      tightConnector.syncSource(localSource, {
        assetId: 'local-oversized-clamped',
        version: '1.0.0',
        title: 'Oversized Local Clamped',
        relativePath: 'oversized-local.csv',
        maxBytes: 1_000_000,
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_MAX_SIZE_EXCEEDED' })
  })

  it('enforces strict SSRF, DNS rebinding, redirect, maxBytes, and SHA-256 guards on HTTP sources', async () => {
    const root = makeTempDir('clinmesh-m2a-http-')
    const catalog = trackCatalog(openDataCatalogStore({ databasePath: ':memory:' }))
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    // Direct SSRF URL guard checks
    const blockedUrls = [
      'http://127.0.0.1/data.csv',
      'http://localhost/data.csv',
      'http://[::1]/data.csv',
      'http://10.0.0.5/data.csv',
      'http://172.16.4.2/data.csv',
      'http://192.168.1.20/data.csv',
      'http://100.64.0.1/data.csv',
      'http://[fd00::1]/data.csv',
      'http://[fe80::1]/data.csv',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://[64:ff9b::169.254.169.254]/data.csv',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://169.254.169.254./latest/meta-data/',
      'https://user:pass@example.org/data.csv',
      'file:///etc/passwd',
    ]

    for (const blocked of blockedUrls) {
      await expect(
        assertSafeRemoteUrl(blocked, { httpsOnly: false, dnsLookup: publicDnsLookup }),
      ).rejects.toBeInstanceOf(DataSourceConnectorError)
    }

    expect(isPrivateOrReservedIpAddress('::ffff:169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIpAddress('::ffff:a9fe:a9fe')).toBe(true)
    expect(isPrivateOrReservedIpAddress('93.184.216.34')).toBe(false)

    // DNS rebinding guard: public hostname resolving to link-local metadata IP
    await expect(
      assertSafeRemoteUrl('https://rebind.example.org/dataset.csv', {
        httpsOnly: false,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_DNS_BLOCKED' })

    // Fail-closed IP parsing: unparseable / octal / decimal / zone-scoped / mismatched-family DNS results MUST be blocked
    const invalidDnsResults = [
      [{ address: 'not-an-ip', family: 4 }],
      [{ address: '0177.0.0.1', family: 4 }],
      [{ address: '2130706433', family: 4 }],
      [{ address: '999.999.999.999', family: 4 }],
      [{ address: 'fe80::1%eth0', family: 6 }],
      [{ address: '2606:2800:220:1:248:1893:25c8:1946%eth0', family: 6 }],
      [{ address: '', family: 4 }],
      [{ address: '93.184.216.34', family: 6 }],
    ]
    for (const badRecords of invalidDnsResults) {
      await expect(
        assertSafeRemoteUrl('https://bad-dns.example.org/dataset.csv', {
          httpsOnly: false,
          dnsLookup: async () => badRecords,
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_DNS_BLOCKED' })
    }
    expect(isPrivateOrReservedIpAddress('not-an-ip')).toBe(true)
    expect(isPrivateOrReservedIpAddress('0177.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIpAddress('fe80::1%eth0')).toBe(true)

    const payload = 'id,val\n1,42\n2,84\n'
    const payloadSha = computeSha256Hex(payload)
    let capturedRedirect: RequestRedirect | undefined

    const connector = new DataSourceConnector({
      blobStore,
      catalog,
      allowedLocalRoots: [root],
      dnsLookup: publicDnsLookup,
      fetchImpl: async (input, init) => {
        capturedRedirect = init?.redirect
        const urlStr = String(input)
        if (urlStr.endsWith('/redirect.csv')) {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
        }
        if (urlStr.endsWith('/oversized.csv')) {
          return new Response('x'.repeat(2_048), { status: 200 })
        }
        return new Response(payload, { status: 200, headers: { 'content-type': 'text/csv' } })
      },
    })

    const httpSource = catalog.upsertDataSource({
      sourceId: 'open-http',
      title: 'Open HTTP Source',
      kind: 'http',
      baseUrl: 'https://datasets.example.org/public',
    })

    // Redirect MUST be blocked
    await expect(
      connector.syncSource(httpSource, {
        assetId: 'redirect-test',
        version: '1.0.0',
        title: 'Redirect Test',
        relativePath: 'redirect.csv',
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'public',
          noDirectIdentifiers: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_REDIRECT_BLOCKED' })
    expect(capturedRedirect).toBe('error')

    // Max size overflow MUST be blocked
    await expect(
      connector.syncSource(httpSource, {
        assetId: 'oversized-test',
        version: '1.0.0',
        title: 'Oversized Test',
        relativePath: 'oversized.csv',
        maxBytes: 256,
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'public',
          noDirectIdentifiers: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_MAX_SIZE_EXCEEDED' })

    // SHA-256 mismatch MUST fail before catalog registration
    await expect(
      connector.syncSource(httpSource, {
        assetId: 'bad-sha-test',
        version: '1.0.0',
        title: 'Bad SHA Test',
        relativePath: 'good.csv',
        expectedSha256: '0'.repeat(64),
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'public',
          noDirectIdentifiers: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_SHA256_MISMATCH' })
    expect(catalog.getAsset('bad-sha-test', '1.0.0')).toBeUndefined()

    // Clamping maxBytes: caller req.maxBytes CANNOT raise a tighter configured source.maxBytes
    const cappedHttpSource = catalog.upsertDataSource({
      sourceId: 'capped-http',
      title: 'Capped HTTP Source',
      kind: 'http',
      baseUrl: 'https://datasets.example.org/public',
      maxBytes: 128,
    })
    await expect(
      connector.syncSource(cappedHttpSource, {
        assetId: 'clamped-http-test',
        version: '1.0.0',
        title: 'Clamped HTTP Test',
        relativePath: 'oversized.csv',
        maxBytes: 100_000,
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'public',
          noDirectIdentifiers: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_MAX_SIZE_EXCEEDED' })

    // Valid HTTP download with exact SHA-256 passes
    const ok = await connector.syncSource(httpSource, {
      assetId: 'good-http-csv',
      version: '1.0.0',
      title: 'Good HTTP CSV',
      relativePath: 'good.csv',
      expectedSha256: payloadSha,
      deidentification: {
        attestedBy: 'qa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'public',
        noDirectIdentifiers: true,
      },
    })
    expect(ok.sha256).toBe(payloadSha)
    expect(catalog.getAsset('good-http-csv', '1.0.0')).toBeDefined()
  })

  it('pins DNS resolution via built-in node:http/node:https fetcher (no TOCTOU, explicit Host/SNI, zero redirects, streaming byte abort)', async () => {
    const root = makeTempDir('clinmesh-m2a-pinned-')
    const catalog = trackCatalog(openDataCatalogStore({ databasePath: ':memory:' }))
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    let receivedHostHeader: string | undefined
    const server = http.createServer((req, res) => {
      receivedHostHeader = req.headers.host
      if (req.url === '/ok.csv') {
        res.writeHead(200, { 'content-type': 'text/csv' })
        res.end('a,b\n1,2\n')
        return
      }
      if (req.url === '/redirect.csv') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      if (req.url === '/stream-big.csv') {
        // Chunked transfer (no Content-Length) exceeding maxBytes mid-stream
        res.writeHead(200, { 'content-type': 'text/csv' })
        res.write('x'.repeat(200))
        res.write('y'.repeat(200))
        res.end()
        return
      }
      res.writeHead(500)
      res.end('server error')
    })

    await new Promise<void>(resolveListen => {
      server.listen(0, '127.0.0.1', () => resolveListen())
    })
    const addr = server.address()
    if (addr === null || typeof addr === 'string') {
      throw new Error('Failed to bind local test server')
    }

    const originalHttpRequest = http.request.bind(http)
    const capturedHttpOptions: HttpRequestOptions[] = []
    const httpSpy = vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      const options = args[0] as HttpRequestOptions
      const callback = args[1] as ((res: http.IncomingMessage) => void) | undefined
      capturedHttpOptions.push(options)
      const rewritten: HttpRequestOptions = {
        ...options,
        lookup: (_host, lookupOpts, cb) => {
          if (lookupOpts.all === true) {
            cb(null, [{ address: '127.0.0.1', family: 4 }])
            return
          }
          cb(null, '127.0.0.1', 4)
        },
      }
      return callback === undefined ? originalHttpRequest(rewritten) : originalHttpRequest(rewritten, callback)
    })

    const capturedHttpsOptions: HttpsRequestOptions[] = []
    const httpsSpy = vi.spyOn(https, 'request').mockImplementation((...args: unknown[]) => {
      const options = args[0] as HttpsRequestOptions
      capturedHttpsOptions.push(options)
      const req = originalHttpRequest({
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: addr.port,
        path: '/ok.csv',
        method: 'GET',
      }, args[1] as ((res: http.IncomingMessage) => void) | undefined)
      return req
    })

    try {
      let dnsCalls = 0
      const pinnedConnector = new DataSourceConnector({
        blobStore,
        catalog,
        allowedLocalRoots: [root],
        // No fetchImpl injected -> exercises real built-in pinned node:http / node:https fetcher!
        dnsLookup: async () => {
          dnsCalls += 1
          return [{ address: '93.184.216.34', family: 4 }]
        },
      })

      const pinnedHttpSource = catalog.upsertDataSource({
        sourceId: 'pinned-http-src',
        title: 'Pinned HTTP Source',
        kind: 'http',
        baseUrl: `http://pinned.example.org:${addr.port}`,
      })

      const okRes = await pinnedConnector.syncSource(pinnedHttpSource, {
        assetId: 'pinned-ok',
        version: '1.0.0',
        title: 'Pinned OK',
        relativePath: 'ok.csv',
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'test',
          noDirectIdentifiers: true,
        },
      })
      expect(okRes.sha256).toBe(computeSha256Hex('a,b\n1,2\n'))
      expect(dnsCalls).toBe(1)
      expect(receivedHostHeader).toBe(`pinned.example.org:${addr.port}`)

      const firstOpts = capturedHttpOptions[0]
      expect(firstOpts?.agent).toBe(false)
      expect(typeof firstOpts?.lookup).toBe('function')
      await new Promise<void>((resolveCheck, rejectCheck) => {
        firstOpts?.lookup?.('rebind-attempt.example.org', { all: true }, (err, result) => {
          if (err !== null) {
            rejectCheck(err)
            return
          }
          expect(result).toEqual([{ address: '93.184.216.34', family: 4 }])
          resolveCheck()
        })
      })

      // 302 redirect rejected without following
      await expect(
        pinnedConnector.syncSource(pinnedHttpSource, {
          assetId: 'pinned-redirect',
          version: '1.0.0',
          title: 'Pinned Redirect',
          relativePath: 'redirect.csv',
          deidentification: {
            attestedBy: 'qa',
            attestedAt: '2026-12-06T00:00:00Z',
            method: 'test',
            noDirectIdentifiers: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_REDIRECT_BLOCKED' })

      // Chunked stream exceeding maxBytes aborts mid-stream
      await expect(
        pinnedConnector.syncSource(pinnedHttpSource, {
          assetId: 'pinned-stream-big',
          version: '1.0.0',
          title: 'Pinned Stream Big',
          relativePath: 'stream-big.csv',
          maxBytes: 256,
          deidentification: {
            attestedBy: 'qa',
            attestedAt: '2026-12-06T00:00:00Z',
            method: 'test',
            noDirectIdentifiers: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_MAX_SIZE_EXCEEDED' })

      // HTTPS sets TLS SNI servername = url.hostname
      const pinnedHttpsSource = catalog.upsertDataSource({
        sourceId: 'pinned-https-src',
        title: 'Pinned HTTPS Source',
        kind: 'http',
        baseUrl: 'https://sni.example.org',
      })
      await pinnedConnector.syncSource(pinnedHttpsSource, {
        assetId: 'pinned-https-ok',
        version: '1.0.0',
        title: 'Pinned HTTPS OK',
        relativePath: 'ok.csv',
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'test',
          noDirectIdentifiers: true,
        },
      })
      expect(capturedHttpsOptions[0]?.servername).toBe('sni.example.org')
      expect(capturedHttpsOptions[0]?.agent).toBe(false)
    } finally {
      httpSpy.mockRestore()
      httpsSpy.mockRestore()
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
      })
    }
  })

  it('syncs S3 local mirror, HTTPS S3 with SigV4 secret store, HuggingFace with HF_TOKEN, and PhysioNet local with mandatory DeidentificationAttestation', async () => {
    const root = makeTempDir('clinmesh-m2a-modes-')
    const mirrorRoot = join(root, 's3-mirror')
    const physioDir = join(root, 'physionet-mimic')
    mkdirSync(join(mirrorRoot, 'clinical-bucket', 'v1'), { recursive: true })
    mkdirSync(physioDir, { recursive: true })

    const s3Csv = 'subject_id,hba1c\n101,7.4\n102,6.2\n'
    writeFileSync(join(mirrorRoot, 'clinical-bucket', 'v1', 'labs.csv'), s3Csv, 'utf8')
    const mimicCsv = 'subject_id,gender,anchor_age\n10001,M,65\n10002,F,58\n'
    writeFileSync(join(physioDir, 'patients.csv'), mimicCsv, 'utf8')

    const catalog = trackCatalog(openDataCatalogStore({ databasePath: ':memory:' }))
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const credentialStore = new RemoteCredentialStore({
      filePath: join(root, 'remote-credentials.json'),
      env: {},
    })

    await credentialStore.set(dataSourceCredentialKey('s3-https-src'), {
      kind: 's3',
      accessKeyId: 'AKIAEXAMPLE1234',
      secretAccessKey: 'super-secret-s3-key-never-in-sqlite',
    })
    await credentialStore.set(dataSourceCredentialKey('hf-src'), {
      kind: 'huggingface',
      token: 'hf_secret_token_never_in_sqlite',
    })

    const capturedHeaders: Record<string, Record<string, string>> = {}
    const hfBody = '{"patient_uid":"100-1","patient":"Cardiology case"}\n'

    const connector = new DataSourceConnector({
      blobStore,
      catalog,
      allowedLocalRoots: [mirrorRoot, physioDir],
      credentialStore,
      dnsLookup: publicDnsLookup,
      fetchImpl: async (input, init) => {
        const urlStr = String(input)
        const headers = new Headers(init?.headers)
        const headerObj: Record<string, string> = {}
        headers.forEach((v, k) => {
          headerObj[k] = v
        })
        capturedHeaders[urlStr] = headerObj

        if (urlStr.includes('huggingface.co')) {
          return new Response(hfBody, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
        }
        return new Response(s3Csv, { status: 200, headers: { 'content-type': 'text/csv' } })
      },
    })

    // 1. S3 offline local mirror
    const s3MirrorSource = catalog.upsertDataSource({
      sourceId: 's3-mirror-src',
      title: 'Offline S3 Mirror',
      kind: 's3',
      bucket: 'clinical-bucket',
      prefix: 'v1',
      localMirrorRootDir: mirrorRoot,
    })
    const s3MirrorRes = await connector.syncSource(s3MirrorSource, {
      assetId: 's3-mirror-labs',
      version: '1.0.0',
      title: 'S3 Mirror Labs',
      relativePath: 'labs.csv',
      deidentification: {
        attestedBy: 'qa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'deid',
        noDirectIdentifiers: true,
      },
    })
    expect(s3MirrorRes.sha256).toBe(computeSha256Hex(s3Csv))

    // 2. HTTPS S3 with SigV4 header signed via RemoteCredentialStore
    const s3HttpsSource = catalog.upsertDataSource(
      {
        sourceId: 's3-https-src',
        title: 'HTTPS S3 Bucket',
        kind: 's3',
        endpoint: 'https://s3.example.org',
        bucket: 'clinical-bucket',
        region: 'us-east-1',
        prefix: 'v1',
      },
      { hasCredentials: true },
    )
    await connector.syncSource(s3HttpsSource, {
      assetId: 's3-https-labs',
      version: '1.0.0',
      title: 'S3 HTTPS Labs',
      relativePath: 'labs.csv',
      deidentification: {
        attestedBy: 'qa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'deid',
        noDirectIdentifiers: true,
      },
    })
    const s3AuthHeader = capturedHeaders['https://s3.example.org/clinical-bucket/v1/labs.csv']?.authorization
    expect(s3AuthHeader).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE1234\//)

    // 3. HuggingFace Hub dataset URL resolver + Bearer token from RemoteCredentialStore
    const hfUrl = buildHuggingFaceDatasetResolveUrl({
      hubBaseUrl: 'https://huggingface.co',
      repoId: 'zhengyun21/PMC-Patients',
      revision: 'main',
      filePath: 'subset/cases.jsonl',
    })
    expect(hfUrl).toBe('https://huggingface.co/datasets/zhengyun21/PMC-Patients/resolve/main/subset/cases.jsonl')

    const hfSource = catalog.upsertDataSource(
      {
        sourceId: 'hf-src',
        title: 'PMC-Patients HF',
        kind: 'huggingface',
        repoId: 'zhengyun21/PMC-Patients',
        revision: 'main',
        defaultFilePath: 'subset/cases.jsonl',
      },
      { hasCredentials: true },
    )
    const hfRes = await connector.syncSource(hfSource, {
      assetId: 'hf-pmc-subset',
      version: '1.0.0',
      title: 'HF PMC Subset',
      deidentification: {
        attestedBy: 'pmc-oa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'published-open-access',
        noDirectIdentifiers: true,
      },
    })
    expect(hfRes.sha256).toBe(computeSha256Hex(hfBody))
    expect(capturedHeaders[hfUrl]?.authorization).toBe('Bearer hf_secret_token_never_in_sqlite')

    // 4. PhysioNet local controlled import: MUST FAIL CLOSED without DeidentificationAttestation!
    const physioSource = catalog.upsertDataSource({
      sourceId: 'physionet-mimic-iv',
      title: 'PhysioNet MIMIC-IV Local',
      kind: 'physionet-local',
      rootDir: physioDir,
      datasetSlug: 'mimic-iv-demo',
      datasetVersion: '2.2',
      accessTier: 'credentialed',
      defaultClassification: 'controlled-deidentified',
      defaultOrigin: 'deidentified-real',
    })

    await expect(
      connector.syncSource(physioSource, {
        assetId: 'mimic-no-attest',
        version: '2.2',
        title: 'Missing Attestation',
        relativePath: 'patients.csv',
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_POLICY_DENIED' })
    expect(catalog.getAsset('mimic-no-attest', '2.2')).toBeUndefined()

    // Explicit noDirectIdentifiers: false MUST ALSO fail closed!
    await expect(
      connector.syncSource(physioSource, {
        assetId: 'mimic-false-attest',
        version: '2.2',
        title: 'False Attestation',
        relativePath: 'patients.csv',
        deidentification: {
          attestedBy: 'admin',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'incomplete',
          noDirectIdentifiers: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_POLICY_DENIED' })

    // With valid DeidentificationAttestation -> succeeds with controlled-deidentified policy
    const physioRes = await connector.syncSource(physioSource, {
      assetId: 'mimic-patients-controlled',
      version: '2.2',
      title: 'MIMIC-IV Patients (Controlled Zone 2)',
      relativePath: 'patients.csv',
      deidentification: {
        attestedBy: 'physionet-credentialed-user',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'HIPAA Safe Harbor + PhysioNet DUA',
        noDirectIdentifiers: true,
      },
    })
    expect(physioRes.classification).toBe('controlled-deidentified')
    expect(physioRes.nature).toBe('observed')
    expect(physioRes.manifest.usagePolicy?.redistribution).toBe('deny')

    // 5. Cross-namespace credential isolation: raw Artifact Remote key (`s3-isolated-src` / `hf-isolated-src`) MUST NEVER be read by DataSourceConnector!
    await credentialStore.set('s3-isolated-src', {
      kind: 's3',
      accessKeyId: 'AKIAWRONGNAMESPACE',
      secretAccessKey: 'artifact-remote-only-secret',
    })
    await credentialStore.set('hf-isolated-src', {
      kind: 'huggingface',
      token: 'hf_artifact_remote_only_token',
    })

    const s3Isolated = catalog.upsertDataSource({
      sourceId: 's3-isolated-src',
      title: 'S3 Without Data-Source Secret',
      kind: 's3',
      endpoint: 'https://s3.example.org',
      bucket: 'clinical-bucket',
      region: 'us-east-1',
    })
    await connector.syncSource(s3Isolated, {
      assetId: 's3-isolated-asset',
      version: '1.0.0',
      title: 'S3 Isolated Asset',
      relativePath: 'isolated.csv',
      deidentification: {
        attestedBy: 'qa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'deid',
        noDirectIdentifiers: true,
      },
    })
    expect(capturedHeaders['https://s3.example.org/clinical-bucket/isolated.csv']?.authorization).toBeUndefined()

    const hfIsolated = catalog.upsertDataSource({
      sourceId: 'hf-isolated-src',
      title: 'HF Without Data-Source Secret',
      kind: 'huggingface',
      repoId: 'zhengyun21/PMC-Patients',
      revision: 'main',
      defaultFilePath: 'subset/isolated.jsonl',
    })
    await connector.syncSource(hfIsolated, {
      assetId: 'hf-isolated-asset',
      version: '1.0.0',
      title: 'HF Isolated Asset',
      deidentification: {
        attestedBy: 'qa',
        attestedAt: '2026-12-06T00:00:00Z',
        method: 'deid',
        noDirectIdentifiers: true,
      },
    })
    const hfIsolatedUrl = buildHuggingFaceDatasetResolveUrl({
      hubBaseUrl: 'https://huggingface.co',
      repoId: 'zhengyun21/PMC-Patients',
      revision: 'main',
      filePath: 'subset/isolated.jsonl',
    })
    expect(capturedHeaders[hfIsolatedUrl]?.authorization).toBeUndefined()

    // 6. S3 virtual-host DNS bucket validation when forcePathStyle === false
    expect(() =>
      s3DataSourceInputSchema.parse({
        sourceId: 'bad-vhost-s3',
        title: 'Bad Virtual-Host S3',
        kind: 's3',
        endpoint: 'https://s3.example.org',
        bucket: 'Invalid_Upper_Bucket!',
        forcePathStyle: false,
      }),
    ).toThrow()
    expect(
      s3DataSourceInputSchema.parse({
        sourceId: 'good-vhost-s3',
        title: 'Good Virtual-Host S3',
        kind: 's3',
        endpoint: 'https://s3.example.org',
        bucket: 'clinical-bucket-1',
        forcePathStyle: false,
      }).forcePathStyle,
    ).toBe(false)
  })
})

describe('DuckDB Data Profiler (Parquet + CSV + outlier/histogram + PII redaction + Catalog caching)', () => {
  it('profiles real Apache Parquet and CSV datasets, computes quantiles/histograms/IQR outliers, redacts identifier & high-cardinality topValues, and caches by (assetId, version, sha256)', async () => {
    const root = makeTempDir('clinmesh-m2a-profiler-')
    const catalog = trackCatalog(openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') }))

    // Build CSV with numeric outliers, missing values, low-cardinality categories, identifier columns, and high-cardinality tags
    const csvLines = [
      'patient_id,patient_name,email,sex,diagnosis_group,creatinine,unique_cohort_tag',
      'P001,Alice Zhang,alice@example.test,F,CKD,1.1,tok_alpha_01',
      'P002,Bob Li,bob@example.test,M,CKD,1.2,tok_beta_02',
      'P003,Carol Wang,carol@example.test,F,CAD,1.3,tok_gamma_03',
      'P004,David Chen,david@example.test,M,CAD,1.4,tok_delta_04',
      'P005,Eve Liu,eve@example.test,F,DM,1.5,tok_epsilon_05',
      'P006,Frank Zhao,frank@example.test,M,CKD,1.6,tok_zeta_06',
      'P007,Grace Sun,grace@example.test,F,CKD,1.7,tok_eta_07',
      'P008,Henry Wu,henry@example.test,M,CAD,1.8,tok_theta_08',
      'P009,Ivy Zhou,ivy@example.test,F,DM,1.9,tok_iota_09',
      'P010,Jack Xu,jack@example.test,M,CKD,2.0,tok_kappa_10',
      'P011,Kelly Ma,kelly@example.test,F,CKD,18.5,tok_lambda_11',
      'P012,Leo Hu,leo@example.test,M,CAD,,tok_mu_12',
    ]
    const csvPath = join(root, 'clinical_cohort.csv')
    writeFileSync(csvPath, `${csvLines.join('\n')}\n`, 'utf8')

    // Materialize genuine Apache Parquet from the same CSV via DuckDB
    const parquetPath = join(root, 'clinical_cohort.parquet')
    await withDuckDbConnection(async (conn) => {
      const escapedCsv = csvPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      const escapedParquet = parquetPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      await conn.run(
        `COPY (SELECT * FROM read_csv_auto('${escapedCsv}', HEADER=true)) TO '${escapedParquet}' (FORMAT PARQUET)`,
      )
    })
    const rawParquet = readFileSync(parquetPath)
    expect(rawParquet.subarray(0, 4).toString('ascii')).toBe('PAR1')

    // Profile Parquet
    const parquetProfile = await profileDatasetFile({
      assetId: 'clinical-cohort-parquet',
      version: '1.0.0',
      filePath: parquetPath,
      allowedLocalRoots: [root],
      catalog,
    })

    expect(parquetProfile.format).toBe('parquet')
    expect(parquetProfile.rowCount).toBe(12)
    expect(parquetProfile.columnCount).toBe(7)
    expect(parquetProfile.cached).toBe(false)

    // Numeric column checks: missingness, quantiles, 8 histogram bins, IQR outlier count (18.5 is 1 outlier!)
    const cr = parquetProfile.columns.find(c => c.name === 'creatinine')
    expect(cr).toBeDefined()
    expect(cr?.nullCount).toBe(1)
    expect(cr?.missingRate).toBeCloseTo(1 / 12, 4)
    expect(cr?.min).toBeCloseTo(1.1, 4)
    expect(cr?.max).toBeCloseTo(18.5, 4)
    expect(cr?.p50).toBeCloseTo(1.6, 4)
    expect(cr?.p25).toBeDefined()
    expect(cr?.p75).toBeDefined()
    expect(cr?.mean).toBeGreaterThan(2.5)
    expect(cr?.stddev).toBeGreaterThan(4.0)
    expect(cr?.histogramBins).toHaveLength(8)
    const binSum = (cr?.histogramBins ?? []).reduce((sum, bin) => sum + bin.count, 0)
    expect(binSum).toBe(11)
    expect(cr?.iqrOutlierCount).toBe(1)

    // Low-cardinality categorical column -> topValues present
    const dxCol = parquetProfile.columns.find(c => c.name === 'diagnosis_group')
    expect(dxCol?.topValues).toBeDefined()
    expect(dxCol?.topValues?.[0]).toMatchObject({ value: 'CKD', count: 6 })
    expect(dxCol?.topValues?.map(v => v.value)).toEqual(['CKD', 'CAD', 'DM'])

    // Identifier columns MUST NEVER emit raw PII values in topValues
    for (const idColName of ['patient_id', 'patient_name', 'email']) {
      const col = parquetProfile.columns.find(c => c.name === idColName)
      expect(col?.topValues).toBeUndefined()
      expect(col?.topValuesRedactedReason).toBe('identifier-column')
    }

    // High-cardinality non-identifier column (uniqueRate = 1.0 >= 0.8) MUST withhold topValues
    const tagCol = parquetProfile.columns.find(c => c.name === 'unique_cohort_tag')
    expect(tagCol?.uniqueRate).toBe(1)
    expect(tagCol?.topValues).toBeUndefined()
    expect(tagCol?.topValuesRedactedReason).toBe('high-cardinality')

    // Zero raw PII string leak anywhere in serialized profile JSON
    const serialized = JSON.stringify(parquetProfile)
    expect(serialized).not.toContain('Alice Zhang')
    expect(serialized).not.toContain('alice@example.test')
    expect(serialized).not.toContain('tok_alpha_01')

    // Cache hit by (assetId, version, sha256)
    const cachedProfile = await profileDatasetFile({
      assetId: 'clinical-cohort-parquet',
      version: '1.0.0',
      filePath: parquetPath,
      allowedLocalRoots: [root],
      catalog,
    })
    expect(cachedProfile.cached).toBe(true)
    expect(cachedProfile.sha256).toBe(parquetProfile.sha256)

    // Profile CSV directly too
    const csvProfile = await profileDatasetFile({
      assetId: 'clinical-cohort-csv',
      version: '1.0.0',
      filePath: csvPath,
      allowedLocalRoots: [root],
      catalog,
    })
    expect(csvProfile.format).toBe('csv')
    expect(csvProfile.rowCount).toBe(12)
    expect(csvProfile.columns.find(c => c.name === 'creatinine')?.iqrOutlierCount).toBe(1)

    // Reject path escape outside allowedLocalRoots
    const outsideDir = makeTempDir('clinmesh-m2a-outside-')
    const outsideCsv = join(outsideDir, 'x.csv')
    writeFileSync(outsideCsv, 'a\n1\n', 'utf8')
    await expect(
      profileDatasetFile({
        assetId: 'outside-csv',
        version: '1.0.0',
        filePath: outsideCsv,
        allowedLocalRoots: [root],
      }),
    ).rejects.toBeInstanceOf(DataProfilerError)
  })

  it('enforces Chinese/English PII redaction, k-anonymity, uniqueRate >= 0.8, free-text length guard, glob metacharacter block, column cap, and .csv.gz profiling', async () => {
    const root = makeTempDir('clinmesh-m2a-profiler-hardening-')
    const longFreeText = 'Patient presented with severe chest pain radiating to left arm for 3 hours with diaphoresis'
    expect(longFreeText.length).toBeGreaterThan(64)

    // 5 rows so boundary_col has 4 distinct values -> uniqueRate === 0.8 exactly!
    // k_anon_col has CKD (x3), CAD (x1 singleton), RARE_SINGLETON (x1) -> singletons omitted!
    const csvLines = [
      '姓名,身份证,手机,住址,clinical_note,boundary_col,k_anon_col,long_text_col,score',
      `张三,110101199001011234,13800000001,北京市朝阳区,胸痛3小时,A,CKD,${longFreeText},10`,
      `张三,110101199001011234,13800000001,北京市朝阳区,胸痛3小时,A,CKD,${longFreeText},12`,
      `李四,110101199001011235,13800000002,上海市浦东区,胸痛3小时,B,CKD,${longFreeText},14`,
      `李四,110101199001011235,13800000002,上海市浦东区,胸痛3小时,C,CAD,${longFreeText},16`,
      `王五,110101199001011236,13800000003,广州市天河区,胸痛3小时,D,RARE_SINGLETON,${longFreeText},18`,
    ]
    const csvGzPath = join(root, 'hardened_cohort.csv.gz')
    writeFileSync(csvGzPath, gzipSync(Buffer.from(`${csvLines.join('\n')}\n`, 'utf8')))

    // 1. Direct .csv.gz profiling
    const gzProfile = await profileDatasetFile({
      assetId: 'hardened-csv-gz',
      version: '1.0.0',
      filePath: csvGzPath,
      allowedLocalRoots: [root],
    })
    expect(gzProfile.format).toBe('csv.gz')
    expect(gzProfile.rowCount).toBe(5)

    // Chinese & English PII/free-text columns redacted even with low cardinality
    for (const piiCol of ['姓名', '身份证', '手机', '住址', 'clinical_note']) {
      const col = gzProfile.columns.find(c => c.name === piiCol)
      expect(col?.topValues).toBeUndefined()
      expect(col?.topValuesRedactedReason).toBe('identifier-column')
    }

    // uniqueRate === 0.8 (exact boundary) MUST be redacted as high-cardinality
    const boundaryCol = gzProfile.columns.find(c => c.name === 'boundary_col')
    expect(boundaryCol?.uniqueRate).toBe(0.8)
    expect(boundaryCol?.topValues).toBeUndefined()
    expect(boundaryCol?.topValuesRedactedReason).toBe('high-cardinality')

    // k-anonymity: HAVING COUNT(*) >= 2 retains CKD (count=3) and omits singletons CAD & RARE_SINGLETON
    const kAnonCol = gzProfile.columns.find(c => c.name === 'k_anon_col')
    expect(kAnonCol?.topValues).toEqual([{ value: 'CKD', count: 3, ratio: 0.6 }])

    // Free-text guard (> 64 chars) suppresses topValues even when uniqueRate = 0.2
    const longTextCol = gzProfile.columns.find(c => c.name === 'long_text_col')
    expect(longTextCol?.topValues).toBeUndefined()
    expect(longTextCol?.topValuesRedactedReason).toBe('free-text')

    const serialized = JSON.stringify(gzProfile)
    expect(serialized).not.toContain('张三')
    expect(serialized).not.toContain('110101199001011234')
    expect(serialized).not.toContain('RARE_SINGLETON')
    expect(serialized).not.toContain(longFreeText)

    // 2. Extensionless BlobStore gzip file with explicit format: 'gzip'
    const blobGzPath = join(root, 'blob_sha256_payload')
    writeFileSync(blobGzPath, gzipSync(Buffer.from('grp,val\nX,1\nX,2\nY,3\nY,4\n', 'utf8')))
    const explicitGzProfile = await profileDatasetFile({
      assetId: 'blob-csv-gz',
      version: '1.0.0',
      filePath: blobGzPath,
      allowedLocalRoots: [root],
      format: 'gzip',
    })
    expect(explicitGzProfile.format).toBe('gzip')
    expect(explicitGzProfile.rowCount).toBe(4)

    // 3. Reject glob metacharacters (`[`, `]`) in filePath BEFORE loading into DuckDB
    const globCsvPath = join(root, 'cohort[1].csv')
    writeFileSync(globCsvPath, 'a\n1\n', 'utf8')
    await expect(
      profileDatasetFile({
        assetId: 'glob-blocked',
        version: '1.0.0',
        filePath: globCsvPath,
        allowedLocalRoots: [root],
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_PATH_ESCAPE' })

    // 4. Reject > 256 columns cap and ensure DataProfilerError never leaks dirname(realFilePath)
    const wideHeaders = Array.from({ length: 260 }, (_, idx) => `c${idx}`).join(',')
    const wideValues = Array.from({ length: 260 }, (_, idx) => String(idx)).join(',')
    const wideCsvPath = join(root, 'too_wide.csv')
    writeFileSync(wideCsvPath, `${wideHeaders}\n${wideValues}\n`, 'utf8')
    try {
      await profileDatasetFile({
        assetId: 'wide-csv',
        version: '1.0.0',
        filePath: wideCsvPath,
        allowedLocalRoots: [root],
      })
      expect.unreachable('Expected >256 column CSV to fail')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(DataProfilerError)
      expect((error as DataProfilerError).code).toBe('PROFILE_EXECUTION_FAILED')
      expect((error as DataProfilerError).message).not.toContain(root)
    }

    // 5. Corrupt Parquet error must NOT leak dirname(realFilePath)
    const corruptParquet = join(root, 'corrupt.parquet')
    writeFileSync(corruptParquet, 'NOT_A_VALID_PARQUET_FILE', 'utf8')
    try {
      await profileDatasetFile({
        assetId: 'corrupt-pq',
        version: '1.0.0',
        filePath: corruptParquet,
        allowedLocalRoots: [root],
      })
      expect.unreachable('Expected corrupt parquet to throw')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(DataProfilerError)
      expect((error as DataProfilerError).message).not.toContain(root)
    }
  })
})

describe('Real Open Dataset Recipes (MIMIC-IV Demo 2.2 & PMC-Patients Subset offline execution)', () => {
  it('validates recipe manifests and executes convert_mimic_demo.py & convert_pmc_patients.py end-to-end into BlobStore + DataCatalogStore', async () => {
    const pythonExe = resolvePythonExecutable()

    // 1. Validate both recipe.json manifests against externalRecipeManifestSchema
    const mimicRecipeDir = resolve(repoRoot, 'data/recipes/mimic-iv-demo-v2.2')
    const pmcRecipeDir = resolve(repoRoot, 'data/recipes/pmc-patients-subset')
    const mimicManifest = externalRecipeManifestSchema.parse(
      JSON.parse(readFileSync(join(mimicRecipeDir, 'recipe.json'), 'utf8')),
    )
    const pmcManifest = externalRecipeManifestSchema.parse(
      JSON.parse(readFileSync(join(pmcRecipeDir, 'recipe.json'), 'utf8')),
    )
    expect(mimicManifest.id).toBe('mimic-iv-demo-v2.2')
    expect(pmcManifest.id).toBe('pmc-patients-subset')

    const workDir = makeTempDir('clinmesh-m2a-recipes-')
    const catalog = trackCatalog(openDataCatalogStore({ databasePath: join(workDir, 'catalog.sqlite') }))
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))

    // 2. Execute MIMIC-IV Demo 2.2 converter against realistic multi-table CSV + CSV.GZ fixtures
    const mimicRawDir = join(workDir, 'mimic-raw', 'hosp')
    mkdirSync(mimicRawDir, { recursive: true })
    writeFileSync(
      join(mimicRawDir, 'patients.csv.gz'),
      gzipSync(
        Buffer.from(
          'subject_id,gender,anchor_age,anchor_year,anchor_year_group,dod\n'
          + '10000032,F,52,2180,2014 - 2016,\n'
          + '10001217,M,67,2157,2011 - 2013,2157-11-28\n',
          'utf8',
        ),
      ),
    )
    writeFileSync(
      join(mimicRawDir, 'admissions.csv.gz'),
      gzipSync(
        Buffer.from(
          'subject_id,hadm_id,admittime,dischtime,deathtime,admission_type,admission_location,discharge_location,insurance,language,marital_status,race,hospital_expire_flag\n'
          + '10000032,22595853,2180-05-06 22:23:00,2180-05-07 17:15:00,,URGENT,TRANSFER FROM HOSPITAL,HOME,Other,ENGLISH,WIDOWED,WHITE,0\n'
          + '10001217,24597018,2157-11-18 22:56:00,2157-11-25 18:00:00,,EW EMER.,EMERGENCY ROOM,HOME HEALTH CARE,Medicare,ENGLISH,MARRIED,WHITE,0\n',
          'utf8',
        ),
      ),
    )
    writeFileSync(
      join(mimicRawDir, 'diagnoses_icd.csv'),
      'subject_id,hadm_id,seq_num,icd_code,icd_version\n'
      + '10000032,22595853,0,5723,\n'
      + '10001217,24597018,1,I214,10\n',
      'utf8',
    )
    writeFileSync(
      join(mimicRawDir, 'd_labitems.csv'),
      'itemid,label,fluid,category\n'
      + '50912,Creatinine,Blood,Chemistry\n'
      + '50983,Na,Blood,Chemistry\n'
      + '51003,Troponin T,Blood,Chemistry\n',
      'utf8',
    )
    writeFileSync(
      join(mimicRawDir, 'labevents.csv.gz'),
      gzipSync(
        Buffer.from(
          'labevent_id,subject_id,hadm_id,itemid,charttime,storetime,value,valuenum,valueuom,ref_range_lower,ref_range_upper,flag\n'
          + '0,10000032,22595853,50912,2180-05-06 23:00:00,2180-05-06 23:45:00,7.2,7.2,,0.4,1.1,\n'
          + '3,10000032,22595853,50983,2180-05-06 23:15:00,2180-05-06 23:50:00,Na,,mEq/L,135,145,\n'
          + '2,10001217,24597018,51003,2157-11-18 23:30:00,2157-11-19 00:10:00,___,,ng/mL,0.0,0.01,abnormal\n',
          'utf8',
        ),
      ),
    )
    writeFileSync(
      join(mimicRawDir, 'prescriptions.csv'),
      'subject_id,hadm_id,pharmacy_id,starttime,stoptime,drug_type,drug,dose_val_rx,dose_unit_rx,route\n'
      + '10001217,24597018,0,2157-11-19 08:00:00,2157-11-25 12:00:00,MAIN,Aspirin,81,mg,PO\n',
      'utf8',
    )

    const mimicSourcesJson = join(workDir, 'mimic-sources.json')
    writeFileSync(mimicSourcesJson, JSON.stringify({ hosp_dir: mimicRawDir }), 'utf8')
    const mimicOutDir = join(workDir, 'mimic-out')

    const mimicRun = await runExternalRecipe({
      command: pythonExe,
      args: [join(mimicRecipeDir, 'convert_mimic_demo.py')],
      request: {
        recipeId: 'mimic-iv-demo-v2.2',
        recipeVersion: '1.0.0',
        sourcesFile: mimicSourcesJson,
        outputDir: mimicOutDir,
        timeoutMs: 30_000,
      },
      blobStore,
      catalog,
    })

    expect(mimicRun.exitCode).toBe(0)
    // 1 Bronze + 5 distinct Silver tables + 1 Gold = 7 Catalog assets; 5 bronze->silver + 5 silver->gold = 10 lineage edges
    expect(mimicRun.registeredAssets).toHaveLength(7)
    expect(mimicRun.recordedLineageEdges).toHaveLength(10)

    const expectedSilverIds = [
      'open-mimic-iv-demo-silver-patients-v2.2',
      'open-mimic-iv-demo-silver-admissions-v2.2',
      'open-mimic-iv-demo-silver-diagnoses-icd-v2.2',
      'open-mimic-iv-demo-silver-labevents-v2.2',
      'open-mimic-iv-demo-silver-prescriptions-v2.2',
    ]
    for (const silverId of expectedSilverIds) {
      const asset = catalog.getAsset(silverId, '1.0.0')
      expect(asset).toBeDefined()
      expect(asset?.manifest.storage.uri).toMatch(/^blob:\/\/sha256\//)
    }

    // Verify all 5 Silver MIMIC assets are directly profileable via DuckDB Data Profiler
    for (const silverId of expectedSilverIds) {
      const asset = catalog.getAsset(silverId, '1.0.0')!
      const blobKey = asset.manifest.storage.uri.slice('blob://'.length)
      const blobPath = resolve(blobStore.rootDir, ...blobKey.split('/'))
      const report = await profileDatasetFile({
        assetId: silverId,
        version: '1.0.0',
        filePath: blobPath,
        allowedLocalRoots: [blobStore.rootDir],
        format: asset.manifest.storage.format === 'parquet' ? 'parquet' : 'ndjson',
        ...(asset.manifest.storage.sha256 === undefined ? {} : { sha256: asset.manifest.storage.sha256 }),
        catalog,
      })
      expect(report.rowCount).toBeGreaterThanOrEqual(1)
    }

    const goldMimicLines = readFileSync(join(mimicOutDir, 'gold/mimic_patient_records.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(goldMimicLines).toHaveLength(2)
    expect(goldMimicLines[0]).toMatchObject({
      schemaVersion: 'clinmesh.patient-record.v1',
      nature: 'observed',
      classification: 'public-deidentified',
      origin: 'open-dataset',
    })

    // Verify "Na" (Sodium!) preservation, zero "7.2 None"/"ICD-None", and falsy-0 ID preservation
    const firstPatient = goldMimicLines[0] as {
      readonly timeline: Array<{
        readonly id: string
        readonly category: string
        readonly summary: string
        readonly payload: Record<string, unknown>
      }>
    }
    const naLab = firstPatient.timeline.find(ev => ev.category === 'laboratory' && ev.payload.itemid === 50983)
    expect(naLab?.payload.label).toBe('Na')
    expect(naLab?.payload.value).toBe('Na')
    const crLab = firstPatient.timeline.find(ev => ev.category === 'laboratory' && ev.payload.itemid === 50912)
    expect(crLab?.id).toBe('mimic-lab-0')
    expect(crLab?.summary).toBe('Creatinine: 7.2')
    expect(crLab?.summary).not.toContain('None')
    const firstDx = firstPatient.timeline.find(ev => ev.category === 'diagnosis')
    expect(firstDx?.id).toBe('mimic-dx-10000032-22595853-0')
    expect(firstDx?.summary).toBe('ICD 5723 (seq 0)')
    expect(firstDx?.summary).not.toContain('ICD-None')

    // Verify NULL preservation on missing lab `valuenum` and falsy-0 pharmacy_id
    const secondPatient = goldMimicLines[1] as {
      readonly timeline: Array<{
        readonly id: string
        readonly category: string
        readonly payload: Record<string, unknown>
      }>
    }
    const troponinEvent = secondPatient.timeline.find(ev => ev.category === 'laboratory')
    expect(troponinEvent?.payload.label).toBe('Troponin T')
    expect(troponinEvent?.payload.valuenum).toBeNull()
    const rxEvent = secondPatient.timeline.find(ev => ev.category === 'medication')
    expect(rxEvent?.id).toBe('mimic-rx-0-0')

    // Reject invalid datasetVersion and forbidden .sqlite input in convert_mimic_demo.py
    await expect(
      runExternalRecipe({
        command: pythonExe,
        args: [join(mimicRecipeDir, 'convert_mimic_demo.py')],
        request: {
          recipeId: 'mimic-iv-demo-v2.2',
          recipeVersion: '1.0.0',
          sourcesFile: mimicSourcesJson,
          outputDir: join(workDir, 'mimic-bad-ver'),
          parameters: { datasetVersion: '../evil' },
          timeoutMs: 15_000,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'RECIPE_EXECUTION_FAILED' })

    const fakeDbPath = join(workDir, 'clinmesh.sqlite')
    writeFileSync(fakeDbPath, 'SQLite format 3\0', 'utf8')
    const badMimicSources = join(workDir, 'mimic-bad-sqlite.json')
    writeFileSync(badMimicSources, JSON.stringify({ patients: fakeDbPath }), 'utf8')
    await expect(
      runExternalRecipe({
        command: pythonExe,
        args: [join(mimicRecipeDir, 'convert_mimic_demo.py')],
        request: {
          recipeId: 'mimic-iv-demo-v2.2',
          recipeVersion: '1.0.0',
          sourcesFile: badMimicSources,
          outputDir: join(workDir, 'mimic-bad-sqlite-out'),
          timeoutMs: 15_000,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'RECIPE_EXECUTION_FAILED' })

    // Reject symlink/junction input directory in convert_mimic_demo.py
    const symlinkMimicDir = join(workDir, 'mimic-link')
    symlinkSync(mimicRawDir, symlinkMimicDir, process.platform === 'win32' ? 'junction' : 'dir')
    const symlinkMimicSources = join(workDir, 'mimic-symlink-sources.json')
    writeFileSync(symlinkMimicSources, JSON.stringify({ hosp_dir: symlinkMimicDir }), 'utf8')
    await expect(
      runExternalRecipe({
        command: pythonExe,
        args: [join(mimicRecipeDir, 'convert_mimic_demo.py')],
        request: {
          recipeId: 'mimic-iv-demo-v2.2',
          recipeVersion: '1.0.0',
          sourcesFile: symlinkMimicSources,
          outputDir: join(workDir, 'mimic-symlink-out'),
          timeoutMs: 15_000,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'RECIPE_EXECUTION_FAILED' })

    // 3. Execute PMC-Patients converter against realistic offline fixture (3 target specialties + 1 non-matching ortho case)
    const pmcFixturePath = join(workDir, 'pmc-fixture.json')
    writeFileSync(
      pmcFixturePath,
      JSON.stringify([
        {
          patient_id: '1001',
          patient_uid: 'PMC7001001-1',
          PMID: '32001001',
          file_path: 'PMC007xxxxxx/PMC7001001.xml',
          title: 'Acute inferior STEMI treated with primary percutaneous coronary intervention',
          patient: 'A 62-year-old man presented with substernal chest pain and ST-segment elevation myocardial infarction requiring coronary angiography and stenting.',
          age: [[62.0, 'year']],
          gender: 'M',
        },
        {
          patient_id: '1004',
          patient_uid: 'Na',
          PMID: '32004004',
          file_path: 'PMC007xxxxxx/PMC7004004.xml',
          title: 'Na',
          patient: 'A 70-year-old man with heart failure and severe hyponatremia.',
          age: [[70.0, 'year']],
          gender: 'M',
        },
        {
          patient_id: '1002',
          patient_uid: `PMC7002002-${'x'.repeat(120)}`,
          PMID: '32002002',
          file_path: 'PMC007xxxxxx/PMC7002002.xml',
          title: 'Diabetic ketoacidosis and chronic kidney disease in type 2 diabetes mellitus',
          patient: 'A 54-year-old woman with type 2 diabetes mellitus and stage 4 chronic kidney disease presented with diabetic ketoacidosis and elevated serum creatinine.',
          age: `${'['.repeat(250)}54${']'.repeat(250)}`,
          gender: 'F',
        },
        {
          patient_id: '1003',
          patient_uid: 'PMC7003003-1',
          PMID: '32003003',
          file_path: 'PMC007xxxxxx/PMC7003003.xml',
          title: 'Distal radius fracture after sports injury',
          patient: 'A 24-year-old athlete sustained an uncomplicated wrist fracture managed with casting.',
          age: [[24.0, 'year']],
          gender: 'M',
        },
      ]),
      'utf8',
    )
    const pmcSourcesJson = join(workDir, 'pmc-sources.json')
    writeFileSync(pmcSourcesJson, JSON.stringify({ pmc_patients: pmcFixturePath }), 'utf8')
    const pmcOutDir = join(workDir, 'pmc-out')

    const pmcRun = await runExternalRecipe({
      command: pythonExe,
      args: [join(pmcRecipeDir, 'convert_pmc_patients.py')],
      request: {
        recipeId: 'pmc-patients-subset',
        recipeVersion: '1.0.0',
        sourcesFile: pmcSourcesJson,
        outputDir: pmcOutDir,
        timeoutMs: 30_000,
      },
      blobStore,
      catalog,
    })

    expect(pmcRun.exitCode).toBe(0)
    expect(pmcRun.registeredAssets).toHaveLength(3)

    const goldBundle = JSON.parse(
      readFileSync(join(pmcOutDir, 'gold/pmc_patients_case_sources.json'), 'utf8'),
    ) as {
      readonly readonlyExternalHistory: boolean
      readonly origin: string
      readonly nature: string
      readonly classification: string
      readonly caseCount: number
      readonly cases: Array<{
        readonly caseSourceId: string
        readonly specialtyTags: string[]
        readonly demographics: { readonly ageYears: number | null; readonly sex: string }
        readonly provenance: { readonly patientUid: string; readonly pmid: string; readonly pmcId: string; readonly articleTitle: string | null }
        readonly nonFabricationGuarantee: { readonly fabricatedLabValues: boolean }
      }>
    }

    expect(goldBundle.readonlyExternalHistory).toBe(true)
    expect(goldBundle.origin).toBe('open-dataset')
    expect(goldBundle.nature).toBe('observed')
    expect(goldBundle.classification).toBe('public-deidentified')
    // Orthopedic case filtered out; 3 target specialty cases retained (including "Na" preservation case)
    expect(goldBundle.caseCount).toBe(3)
    expect(goldBundle.cases[0]?.specialtyTags).toEqual(['cardiology'])
    expect(goldBundle.cases[0]?.provenance).toMatchObject({ pmid: '32001001', pmcId: 'PMC7001001' })
    expect(goldBundle.cases[0]?.demographics).toMatchObject({ ageYears: 62, sex: 'male' })
    expect(goldBundle.cases[1]?.provenance.patientUid).toBe('Na')
    expect(goldBundle.cases[1]?.provenance.articleTitle).toBe('Na')
    expect(goldBundle.cases[2]?.specialtyTags).toEqual(['endocrinology', 'nephrology'])
    expect(goldBundle.cases[2]?.nonFabricationGuarantee.fabricatedLabValues).toBe(false)
    // Verify long patient_uid was capped (sanitize_case_id <= 80 chars, prefix 'pmc-patient-' is 12 chars -> <= 92)
    expect(goldBundle.cases[2]?.caseSourceId.length).toBeLessThanOrEqual(92)
    expect(goldBundle.cases[2]?.caseSourceId.slice('pmc-patient-'.length).length).toBeLessThanOrEqual(80)

    // Verify blob digest integrity matches registered Gold Case Source asset
    const goldAsset = catalog.getAsset('open-pmc-patients-subset-case-sources', '1.0.0')
    expect(goldAsset).toBeDefined()
    const rawGoldBytes = readFileSync(join(pmcOutDir, 'gold/pmc_patients_case_sources.json'))
    expect(goldAsset?.manifest.storage.sha256).toBe(
      createHash('sha256').update(rawGoldBytes).digest('hex'),
    )

    // Reject .sqlite input and symlinked directory in convert_pmc_patients.py
    const badPmcSources = join(workDir, 'pmc-bad-sqlite.json')
    writeFileSync(badPmcSources, JSON.stringify({ pmc_patients: fakeDbPath }), 'utf8')
    await expect(
      runExternalRecipe({
        command: pythonExe,
        args: [join(pmcRecipeDir, 'convert_pmc_patients.py')],
        request: {
          recipeId: 'pmc-patients-subset',
          recipeVersion: '1.0.0',
          sourcesFile: badPmcSources,
          outputDir: join(workDir, 'pmc-bad-sqlite-out'),
          timeoutMs: 15_000,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'RECIPE_EXECUTION_FAILED' })

    const pmcRealDir = join(workDir, 'pmc-real-dir')
    mkdirSync(pmcRealDir, { recursive: true })
    writeFileSync(join(pmcRealDir, 'cases.json'), readFileSync(pmcFixturePath))
    const pmcLinkDir = join(workDir, 'pmc-link-dir')
    symlinkSync(pmcRealDir, pmcLinkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const symlinkPmcSources = join(workDir, 'pmc-symlink-sources.json')
    writeFileSync(symlinkPmcSources, JSON.stringify({ pmc_patients: 'pmc-link-dir/cases.json' }), 'utf8')
    await expect(
      runExternalRecipe({
        command: pythonExe,
        args: [join(pmcRecipeDir, 'convert_pmc_patients.py')],
        request: {
          recipeId: 'pmc-patients-subset',
          recipeVersion: '1.0.0',
          sourcesFile: symlinkPmcSources,
          outputDir: join(workDir, 'pmc-symlink-out'),
          timeoutMs: 15_000,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'RECIPE_EXECUTION_FAILED' })
  })
})
