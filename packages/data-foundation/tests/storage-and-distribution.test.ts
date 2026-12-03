import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  HuggingFaceRemoteAdapter,
  HttpsReleaseAdapter,
  LocalRemoteAdapter,
  RemoteVisibilityViolationError,
  S3RemoteAdapter,
  assertRemoteVisibilityAllowed,
  packDirectoryToBundle,
  unpackAndVerifyBundle,
  verifyBundleDirectory,
} from '../src/distribution.ts'
import { DataPackManager } from '../src/packs.ts'
import type {
  ArtifactRemoteConfig,
  ClinMeshAssetManifest,
  HuggingFaceRemoteConfig,
  S3RemoteConfig,
} from '../src/schemas.ts'
import { RemoteCredentialStore } from '../src/secrets.ts'
import {
  LocalFsBlobStore,
  S3BlobStore,
  S3HttpError,
  computeFileSha256AndSize,
  computeSha256Hex,
  contentAddressedBlobKey,
  signAwsV4Request,
} from '../src/storage.ts'

const tempDirs: string[] = []
const openStores: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeAssetManifest(overrides?: Partial<ClinMeshAssetManifest>): ClinMeshAssetManifest {
  return {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'clinmesh.case-pack.chest-pain-01',
    version: '1.0.0',
    category: 'simulation',
    packKind: 'case-pack',
    title: 'Chest Pain Golden Case 01',
    classification: 'synthetic',
    origin: 'authored-synthetic',
    source: {
      publisher: 'ClinMesh',
      sourceId: 'case-01',
    },
    license: {
      id: 'CC0-1.0',
      redistribution: true,
    },
    storage: {
      format: 'clinmesh.pack.v1',
      uri: 'packs/clinmesh.case-pack.chest-pain-01/1.0.0',
    },
    createdAt: '2026-12-01T08:00:00Z',
    ...overrides,
  }
}

interface MockS3Object {
  bytes: Uint8Array
  contentType: string
  metaSha256: string
  etag: string
  lastModified: string
}

function createMockS3Fetch(options?: {
  readonly listPageSize?: number
  readonly failMultipartPartNumber?: number
}) {
  const objects = new Map<string, MockS3Object>()
  const uploads = new Map<string, { key: string; contentType: string; metaSha256: string; parts: Map<number, Uint8Array> }>()
  let uploadCounter = 0
  const calls: { method: string; url: string; headers: Record<string, string> }[] = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(urlStr)
    const method = (init?.method ?? 'GET').toUpperCase()
    const rawHeaders = new Headers(init?.headers)
    const headerRecord: Record<string, string> = {}
    rawHeaders.forEach((value, key) => {
      headerRecord[key.toLowerCase()] = value
    })
    calls.push({ method, url: urlStr, headers: headerRecord })

    // Verify SigV4 headers are always attached
    if (!headerRecord.authorization?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('Missing SigV4', { status: 403 })
    }

    const segments = url.pathname.replace(/^\/+/, '').split('/')
    const key = segments.slice(1).map(decodeURIComponent).join('/')

    const readBodyBytes = async (): Promise<Uint8Array> => {
      if (init?.body === undefined || init.body === null) return new Uint8Array(0)
      if (typeof init.body === 'string') return new TextEncoder().encode(init.body)
      if (init.body instanceof Uint8Array) return new Uint8Array(init.body)
      if (init.body instanceof ArrayBuffer) return new Uint8Array(init.body)
      return new Uint8Array(await new Response(init.body).arrayBuffer())
    }

    // ListObjectsV2
    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const matching = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const pageSize = options?.listPageSize ?? 1000
      const startIndex = Number(url.searchParams.get('continuation-token') ?? '0')
      const slice = matching.slice(startIndex, startIndex + pageSize)
      const isTruncated = startIndex + pageSize < matching.length
      const xml = [
        '<ListBucketResult>',
        `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>`,
        ...(isTruncated ? [`<NextContinuationToken>${startIndex + pageSize}</NextContinuationToken>`] : []),
        ...slice.map(
          ([k, obj]) =>
            `<Contents><Key>${k}</Key><Size>${obj.bytes.byteLength}</Size><LastModified>${obj.lastModified}</LastModified><ETag>${obj.etag}</ETag></Contents>`,
        ),
        '</ListBucketResult>',
      ].join('')
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
    }

    // Multipart initiate
    if (method === 'POST' && url.searchParams.has('uploads')) {
      uploadCounter += 1
      const uploadId = `upload-${uploadCounter}`
      uploads.set(uploadId, {
        key,
        contentType: headerRecord['content-type'] ?? 'application/octet-stream',
        metaSha256: headerRecord['x-amz-meta-sha256'] ?? '',
        parts: new Map(),
      })
      return new Response(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`, {
        status: 200,
      })
    }

    // Multipart upload part
    if (method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
      const uploadId = url.searchParams.get('uploadId')!
      const partNumber = Number(url.searchParams.get('partNumber'))
      if (options?.failMultipartPartNumber === partNumber) {
        return new Response('Injected part failure', { status: 500 })
      }
      const upload = uploads.get(uploadId)
      if (upload === undefined) return new Response('NoSuchUpload', { status: 404 })
      const bytes = await readBodyBytes()
      upload.parts.set(partNumber, bytes)
      return new Response(null, { status: 200, headers: { etag: `"etag-${partNumber}"` } })
    }

    // Multipart complete
    if (method === 'POST' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId')!
      const upload = uploads.get(uploadId)
      if (upload === undefined) return new Response('NoSuchUpload', { status: 404 })
      const orderedParts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, bytes]) => bytes)
      const totalLen = orderedParts.reduce((acc, part) => acc + part.byteLength, 0)
      const merged = new Uint8Array(totalLen)
      let offset = 0
      for (const part of orderedParts) {
        merged.set(part, offset)
        offset += part.byteLength
      }
      objects.set(upload.key, {
        bytes: merged,
        contentType: upload.contentType,
        metaSha256: upload.metaSha256 || computeSha256Hex(merged),
        etag: `"${computeSha256Hex(merged).slice(0, 32)}"`,
        lastModified: new Date().toUTCString(),
      })
      uploads.delete(uploadId)
      return new Response('<CompleteMultipartUploadResult />', { status: 200 })
    }

    // Multipart abort
    if (method === 'DELETE' && url.searchParams.has('uploadId')) {
      uploads.delete(url.searchParams.get('uploadId')!)
      return new Response(null, { status: 204 })
    }

    // PutObject
    if (method === 'PUT') {
      const bytes = await readBodyBytes()
      objects.set(key, {
        bytes,
        contentType: headerRecord['content-type'] ?? 'application/octet-stream',
        metaSha256: headerRecord['x-amz-meta-sha256'] ?? computeSha256Hex(bytes),
        etag: `"${computeSha256Hex(bytes).slice(0, 32)}"`,
        lastModified: new Date().toUTCString(),
      })
      return new Response(null, { status: 200 })
    }

    // HeadObject
    if (method === 'HEAD') {
      const obj = objects.get(key)
      if (obj === undefined) return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: {
          'content-length': String(obj.bytes.byteLength),
          'content-type': obj.contentType,
          'x-amz-meta-sha256': obj.metaSha256,
          etag: obj.etag,
          'last-modified': obj.lastModified,
        },
      })
    }

    // GetObject (+ Range)
    if (method === 'GET') {
      const obj = objects.get(key)
      if (obj === undefined) return new Response('NotFound', { status: 404 })
      const range = headerRecord.range
      if (range !== undefined) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range)
        if (match !== null) {
          const start = Number(match[1])
          const end = Math.min(Number(match[2]), obj.bytes.byteLength - 1)
          const slice = obj.bytes.slice(start, end + 1)
          return new Response(slice, {
            status: 206,
            headers: {
              'content-range': `bytes ${start}-${end}/${obj.bytes.byteLength}`,
              'content-length': String(slice.byteLength),
            },
          })
        }
      }
      const copy = new Uint8Array(obj.bytes.byteLength)
      copy.set(obj.bytes)
      return new Response(copy, {
        status: 200,
        headers: { 'content-type': obj.contentType },
      })
    }

    // DeleteObject
    if (method === 'DELETE') {
      const existed = objects.delete(key)
      return new Response(null, { status: existed ? 204 : 404 })
    }

    return new Response('Unsupported', { status: 400 })
  }

  return { fetchImpl, objects, uploads, calls }
}

function createMockHfHubFetch(options: { readonly isPrivate: boolean; readonly lfsThreshold?: number }) {
  const files = new Map<string, Uint8Array>()
  const lfsBlobs = new Map<string, Uint8Array>()
  const calls: { method: string; url: string }[] = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(urlStr)
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ method, url: urlStr })

    // Repo inspect API
    if (method === 'GET' && /^\/api\/(datasets|models|spaces)\/[^/]+\/[^/]+$/.test(url.pathname)) {
      return Response.json({ id: url.pathname.split('/').slice(3).join('/'), private: options.isPrivate })
    }

    // Preupload API
    if (method === 'POST' && url.pathname.includes('/preupload/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { files: { path: string; size: number }[] }
      const threshold = options.lfsThreshold ?? 1024 * 1024
      return Response.json({
        files: body.files.map(file => ({
          path: file.path,
          uploadMode: file.size >= threshold ? 'lfs' : 'regular',
        })),
      })
    }

    // LFS batch API
    if (method === 'POST' && url.pathname.endsWith('/info/lfs/objects/batch')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { objects: { oid: string; size: number }[] }
      return Response.json({
        transfer: 'basic',
        objects: body.objects.map(obj => ({
          oid: obj.oid,
          size: obj.size,
          actions: lfsBlobs.has(obj.oid)
            ? undefined
            : {
                upload: {
                  href: `${url.origin}/lfs-upload/${obj.oid}`,
                  header: { 'x-lfs-test': '1' },
                },
              },
        })),
      })
    }

    // LFS upload PUT
    if (method === 'PUT' && url.pathname.startsWith('/lfs-upload/')) {
      const oid = url.pathname.slice('/lfs-upload/'.length)
      const bytes = init?.body instanceof Uint8Array
        ? new Uint8Array(init.body)
        : new Uint8Array(await new Response(init?.body ?? null).arrayBuffer())
      lfsBlobs.set(oid, bytes)
      return new Response(null, { status: 200 })
    }

    // Commit API (NDJSON)
    if (method === 'POST' && url.pathname.includes('/commit/')) {
      const lines = String(init?.body ?? '')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      for (const line of lines) {
        const op = JSON.parse(line) as {
          key: string
          value: { path?: string; content?: string; oid?: string }
        }
        if (op.key === 'file' && op.value.path !== undefined && op.value.content !== undefined) {
          const buf = Buffer.from(op.value.content, 'base64')
          files.set(op.value.path, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        } else if (op.key === 'lfsFile' && op.value.path !== undefined && op.value.oid !== undefined) {
          const blob = lfsBlobs.get(op.value.oid)
          if (blob === undefined) return new Response('Missing LFS blob', { status: 400 })
          files.set(op.value.path, blob)
        }
      }
      return Response.json({ commitOid: 'commit-sha-123' })
    }

    // Tree listing API
    if (method === 'GET' && url.pathname.includes('/tree/')) {
      const treeIdx = url.pathname.indexOf('/tree/')
      const afterTree = url.pathname.slice(treeIdx + '/tree/'.length)
      const slashIdx = afterTree.indexOf('/')
      const prefix = slashIdx === -1 ? '' : decodeURIComponent(afterTree.slice(slashIdx + 1))
      const entries = [...files.keys()]
        .filter(path => prefix.length === 0 || path.startsWith(`${prefix}/`) || path === prefix)
        .sort()
        .map(path => ({ type: 'file', path }))
      return Response.json(entries)
    }

    // Resolve file download & existence check (HEAD)
    if ((method === 'GET' || method === 'HEAD') && url.pathname.includes('/resolve/')) {
      const resolveIdx = url.pathname.indexOf('/resolve/')
      const afterResolve = url.pathname.slice(resolveIdx + '/resolve/'.length)
      const slashIdx = afterResolve.indexOf('/')
      const filePath = afterResolve.slice(slashIdx + 1).split('/').map(decodeURIComponent).join('/')
      const bytes = files.get(filePath)
      if (bytes === undefined) return new Response(method === 'HEAD' ? null : 'NotFound', { status: 404 })
      if (method === 'HEAD') return new Response(null, { status: 200 })
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return new Response(copy, { status: 200 })
    }

    return new Response(`Unhandled mock HF route: ${method} ${url.pathname}`, { status: 404 })
  }

  return { fetchImpl, files, lfsBlobs, calls }
}

describe('LocalFsBlobStore', () => {
  it('supports put, head, get, true positional Range GET, SHA-256 verification, list, delete, and blocks path traversal', async () => {
    const root = makeTempDir('clinmesh-local-blob-')
    const store = new LocalFsBlobStore(root)

    const payload = new TextEncoder().encode('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    const expectedSha = computeSha256Hex(payload)

    const meta = await store.put('samples/alpha.bin', payload, {
      contentType: 'application/octet-stream',
      expectedSha256: expectedSha,
    })
    expect(meta.sha256).toBe(expectedSha)
    expect(meta.byteLength).toBe(payload.byteLength)

    // Mismatched expectedSha256 is rejected before persisting
    await expect(
      store.put('samples/bad.bin', payload, { expectedSha256: '0'.repeat(64) }),
    ).rejects.toThrow(/BLOB_SHA256_MISMATCH/)
    expect(await store.head('samples/bad.bin')).toBeUndefined()

    // Range GET reads exact byte slice and clamps upper bound
    const slice = await store.getRange('samples/alpha.bin', 10, 15)
    expect(new TextDecoder().decode(slice.bytes)).toBe('ABCDEF')
    expect(slice.start).toBe(10)
    expect(slice.end).toBe(15)
    expect(slice.totalLength).toBe(payload.byteLength)

    const clamped = await store.getRange('samples/alpha.bin', 33, 999)
    expect(new TextDecoder().decode(clamped.bytes)).toBe('XYZ')
    expect(clamped.end).toBe(payload.byteLength - 1)

    await expect(store.getRange('samples/alpha.bin', 500, 510)).rejects.toThrow(RangeError)

    // Verification & listing
    expect(await store.verifySha256('samples/alpha.bin', expectedSha)).toBe(true)
    expect(await store.verifySha256('samples/alpha.bin', 'f'.repeat(64))).toBe(false)
    expect(await store.list('samples/')).toHaveLength(1)

    // Path traversal attempts are strictly blocked
    for (const badKey of ['../outside.txt', 'a/../../escape.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\\b.txt']) {
      await expect(store.put(badKey, payload)).rejects.toThrow(/INVALID_STORAGE_KEY/)
      await expect(store.get(badKey)).rejects.toThrow(/INVALID_STORAGE_KEY/)
    }

    expect(await store.delete('samples/alpha.bin')).toBe(true)
    expect(await store.delete('samples/alpha.bin')).toBe(false)
  })

  it('supports putStream/getStream, preserves legitimate .tmp. names in list(), and guarantees closed FDs in computeFileSha256AndSize', async () => {
    const root = makeTempDir('clinmesh-local-stream-')
    const store = new LocalFsBlobStore(root)

    const chunks = [
      new TextEncoder().encode('stream-chunk-1|'),
      new TextEncoder().encode('stream-chunk-2|'),
      new TextEncoder().encode('stream-chunk-3'),
    ]
    const fullBytes = new TextEncoder().encode('stream-chunk-1|stream-chunk-2|stream-chunk-3')
    const expectedSha = computeSha256Hex(fullBytes)

    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const meta = await store.putStream('reports/monthly.tmp.csv', webStream, {
      contentType: 'text/csv',
      expectedSha256: expectedSha,
    })
    expect(meta.sha256).toBe(expectedSha)
    expect(meta.byteLength).toBe(fullBytes.byteLength)

    // Mismatched expectedSha256 rejects and does not publish target file
    const badStream = (async function* () {
      yield new TextEncoder().encode('corrupt')
    })()
    await expect(
      store.putStream('reports/rejected.bin', badStream, { expectedSha256: '0'.repeat(64) }),
    ).rejects.toThrow(/BLOB_SHA256_MISMATCH/)
    expect(await store.head('reports/rejected.bin')).toBeUndefined()

    // getStream reads back exact bytes and closes FD cleanly
    const readStream = await store.getStream('reports/monthly.tmp.csv')
    const collected = new Uint8Array(await new Response(readStream).arrayBuffer())
    expect(collected).toEqual(fullBytes)

    // Legitimate .tmp. user file is listed, whereas real atomic temp file suffix is excluded
    await writeFile(join(root, 'reports', 'monthly.tmp.csv.tmp.9999.a1b2c3d4-e5f6'), 'temp', 'utf8')
    const listed = await store.list('reports/')
    expect(listed.map(entry => entry.key)).toEqual(['reports/monthly.tmp.csv'])

    // computeFileSha256AndSize closes its file handle before returning (immediate Windows delete succeeds)
    const tempFile = join(root, 'fd-check.bin')
    await writeFile(tempFile, fullBytes)
    const digest = await computeFileSha256AndSize(tempFile)
    expect(digest).toEqual({ sha256: expectedSha, byteLength: fullBytes.byteLength })
    rmSync(tempFile)
  })
})

describe('AWS SigV4 signing & S3BlobStore', () => {
  it('matches official AWS S3 Signature V4 GET Object test vector exactly', () => {
    // Official AWS S3 SigV4 documentation test vector:
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
    const signed = signAwsV4Request({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      region: 'us-east-1',
      service: 's3',
      credentials: {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
      headers: {
        Range: 'bytes=0-9',
      },
      timestamp: new Date('2013-05-24T00:00:00Z'),
    })

    expect(signed.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
    expect(signed.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )

    // Session token is signed when provided
    const withToken = signAwsV4Request({
      method: 'HEAD',
      url: 'https://r2.example.com/bucket/item.bin',
      region: 'auto',
      credentials: {
        accessKeyId: 'AKIA123',
        secretAccessKey: 'secret123',
        sessionToken: 'temp-session-token',
      },
      timestamp: new Date('2026-12-01T00:00:00Z'),
    })
    expect(withToken.headers['x-amz-security-token']).toBe('temp-session-token')
    expect(withToken.authorization).toContain('x-amz-security-token')
  })

  it('supports PutObject, Multipart upload + abort on failure, Range GET, Head, paginated List, verifySha256, and Delete', async () => {
    const mock = createMockS3Fetch({ listPageSize: 1 })
    const store = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      prefix: 'tenant-a',
      credentials: { accessKeyId: 'AKIA-TEST', secretAccessKey: 'SECRET-TEST' },
      fetchImpl: mock.fetchImpl,
      multipartThresholdBytes: 100,
      multipartPartSizeBytes: 40,
    })

    // Small single PutObject
    const smallBytes = new TextEncoder().encode('hello-clinmesh-s3')
    await store.put('docs/readme.txt', smallBytes, { contentType: 'text/plain' })
    expect(await store.verifySha256('docs/readme.txt', computeSha256Hex(smallBytes))).toBe(true)

    const head = await store.head('docs/readme.txt')
    expect(head?.byteLength).toBe(smallBytes.byteLength)

    // Range GET
    const range = await store.getRange('docs/readme.txt', 6, 13)
    expect(new TextDecoder().decode(range.bytes)).toBe('clinmesh')
    expect(range.totalLength).toBe(smallBytes.byteLength)

    // Large Multipart upload (115 bytes -> 3 parts: 40 + 40 + 35)
    const largeBytes = new Uint8Array(115)
    for (let i = 0; i < largeBytes.length; i += 1) largeBytes[i] = i % 251
    await store.put('blobs/large.bin', largeBytes)
    expect(mock.calls.some(c => c.method === 'POST' && c.url.includes('uploads='))).toBe(true)
    expect(mock.calls.filter(c => c.method === 'PUT' && c.url.includes('partNumber=')).length).toBe(3)
    expect(await store.get('blobs/large.bin')).toEqual(largeBytes)

    // Paginated ListObjectsV2 across 2 pages (pageSize: 1)
    const listed = await store.list()
    expect(listed.map(item => item.key)).toEqual(['blobs/large.bin', 'docs/readme.txt'])

    // Delete
    expect(await store.delete('docs/readme.txt')).toBe(true)
    expect(await store.head('docs/readme.txt')).toBeUndefined()

    // Failed multipart upload triggers AbortMultipartUpload
    const failingMock = createMockS3Fetch({ failMultipartPartNumber: 2 })
    const failingStore = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      credentials: { accessKeyId: 'AKIA-TEST', secretAccessKey: 'SECRET-TEST' },
      fetchImpl: failingMock.fetchImpl,
      multipartThresholdBytes: 50,
      multipartPartSizeBytes: 30,
    })
    await expect(failingStore.put('blobs/abort.bin', new Uint8Array(90))).rejects.toThrow(/UploadPart #2 failed/)
    expect(failingMock.uploads.size).toBe(0)
    expect(failingMock.calls.some(c => c.method === 'DELETE' && c.url.includes('uploadId='))).toBe(true)
  })

  it('hardens S3 URI encoding, ListObjectsV2 XML entity decoding, empty uploads, and CompleteMultipartUpload 200-OK XML errors', async () => {
    // Rejects non-positive multipart configuration before any network calls
    expect(
      () =>
        new S3BlobStore({
          endpoint: 'https://s3.local.test',
          bucket: 'clinmesh-bucket',
          region: 'auto',
          credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
          multipartPartSizeBytes: 0,
        }),
    ).toThrow(RangeError)

    // Special-character keys are RFC-3986 encoded in request URLs & canonical URI, and XML entities decode cleanly without double-decoding
    const seenUrls: string[] = []
    let completeAbortCount = 0
    const customFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(urlStr)
      const method = (init?.method ?? 'GET').toUpperCase()
      seenUrls.push(`${method} ${urlStr}`)

      if (method === 'GET' && url.searchParams.get('list-type') === '2') {
        const xml = [
          '<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">',
          '<s3:IsTruncated>false</s3:IsTruncated>',
          '<s3:Contents>',
          '<s3:Key xml:space="preserve">prefix/a&amp;b&#39;s &lt;v0&gt; &amp;lt;v1&amp;gt; (1)+2.json</s3:Key>',
          '<s3:Size>42</s3:Size>',
          '<s3:ETag>&quot;abc123&quot;</s3:ETag>',
          '</s3:Contents>',
          '</s3:ListBucketResult>',
        ].join('')
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
      }
      if (method === 'POST' && url.searchParams.has('uploads')) {
        return new Response('<InitiateMultipartUploadResult><UploadId>up-err</UploadId></InitiateMultipartUploadResult>', {
          status: 200,
        })
      }
      if (method === 'PUT' && url.searchParams.has('partNumber')) {
        return new Response(null, { status: 200, headers: { etag: '"part-etag-1"' } })
      }
      if (method === 'POST' && url.searchParams.has('uploadId')) {
        // S3 can report assembly failure inside an HTTP 200 OK XML <Error> body
        return new Response('<Error><Code>InternalError</Code><Message>Assembly failed</Message></Error>', {
          status: 200,
        })
      }
      if (method === 'DELETE' && url.searchParams.has('uploadId')) {
        completeAbortCount += 1
        return new Response(null, { status: 204 })
      }
      if (method === 'PUT') {
        return new Response(null, { status: 200 })
      }
      return new Response('Unhandled', { status: 404 })
    }

    const store = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      prefix: 'prefix',
      credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: customFetch,
      multipartThresholdBytes: 1,
      multipartPartSizeBytes: 10,
    })

    // Empty 0-byte blob must NEVER initiate multipart upload even when multipartThresholdBytes === 1
    await store.put('dir/empty (0)+%.txt', new Uint8Array(0))
    expect(seenUrls[0]).toBe('PUT https://s3.local.test/clinmesh-bucket/prefix/dir/empty%20%280%29%2B%25.txt')

    // ListObjectsV2 decodes named + numeric entities once without double-unescaping &amp;lt;
    const listed = await store.list()
    expect(listed).toEqual([
      {
        key: "a&b's <v0> &lt;v1&gt; (1)+2.json",
        byteLength: 42,
        etag: 'abc123',
      },
    ])

    // HTTP 200 <Error> on CompleteMultipartUpload fails and invokes AbortMultipartUpload
    await expect(store.put('dir/big.bin', new Uint8Array(12))).rejects.toThrow(/InternalError/)
    expect(completeAbortCount).toBe(1)
  })

  it('validates bucket name, separates ETag from sha256 in head(), rethrows 403/500 in verifySha256(), and supports putStream/getStream', async () => {
    for (const badBucket of ['.', '..', 'a/b', '.staging']) {
      expect(
        () =>
          new S3BlobStore({
            endpoint: 'https://s3.local.test',
            bucket: badBucket,
            region: 'auto',
            credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
          }),
      ).toThrow(/INVALID_S3_BUCKET/)
    }

    // head() must NOT conflate MD5/multipart ETag with sha256, and verifySha256() must rethrow 403/500 & invalid key
    const etagOnlyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'HEAD' && url.pathname.endsWith('/md5-only.bin')) {
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': '12',
            etag: '"d41d8cd98f00b204e9800998ecf8427e-2"',
          },
        })
      }
      if (method === 'HEAD' && url.pathname.endsWith('/checksum-b64.bin')) {
        const expectedHex = computeSha256Hex('verified')
        const b64 = Buffer.from(expectedHex, 'hex').toString('base64')
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': '8',
            'x-amz-checksum-sha256': b64,
            etag: '"not-a-sha256"',
          },
        })
      }
      if (method === 'GET' && url.pathname.endsWith('/forbidden.bin')) {
        return new Response('AccessDenied', { status: 403 })
      }
      if (method === 'GET' && url.pathname.endsWith('/missing.bin')) {
        return new Response('NotFound', { status: 404 })
      }
      return new Response('Error', { status: 500 })
    }

    const strictStore = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: etagOnlyFetch,
    })

    const md5Head = await strictStore.head('md5-only.bin')
    expect(md5Head?.sha256).toBeUndefined()
    expect(md5Head?.etag).toBe('d41d8cd98f00b204e9800998ecf8427e-2')

    const b64Head = await strictStore.head('checksum-b64.bin')
    expect(b64Head?.sha256).toBe(computeSha256Hex('verified'))

    // verifySha256 returns false ONLY on 404; rethrows 403, 500, and invalid key errors
    expect(await strictStore.verifySha256('missing.bin', 'a'.repeat(64))).toBe(false)
    await expect(strictStore.verifySha256('forbidden.bin', 'a'.repeat(64))).rejects.toBeInstanceOf(S3HttpError)
    await expect(strictStore.verifySha256('server-err.bin', 'a'.repeat(64))).rejects.toBeInstanceOf(S3HttpError)
    await expect(strictStore.verifySha256('../escape.bin', 'a'.repeat(64))).rejects.toThrow(/INVALID_STORAGE_KEY/)

    // Streaming putStream (both single PUT & multipart) + getStream round-trip
    const mock = createMockS3Fetch()
    const streamStore = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: mock.fetchImpl,
      multipartThresholdBytes: 50,
      multipartPartSizeBytes: 30,
    })

    const streamData = new Uint8Array(95)
    for (let i = 0; i < streamData.length; i += 1) streamData[i] = (i * 7) % 256
    const expectedSha = computeSha256Hex(streamData)

    const asyncChunks = (async function* () {
      yield streamData.subarray(0, 20)
      yield streamData.subarray(20, 65)
      yield streamData.subarray(65, 95)
    })()

    const putMeta = await streamStore.putStream('streamed/big.bin', asyncChunks, {
      contentType: 'application/octet-stream',
      expectedSha256: expectedSha,
    })
    expect(putMeta.sha256).toBe(expectedSha)
    expect(putMeta.byteLength).toBe(95)
    expect(mock.calls.some(c => c.method === 'POST' && c.url.includes('uploads='))).toBe(true)

    const downStream = await streamStore.getStream('streamed/big.bin')
    const downloaded = new Uint8Array(await new Response(downStream).arrayBuffer())
    expect(downloaded).toEqual(streamData)

    // Mismatched expectedSha256 during multipart putStream aborts upload cleanly
    const abortChunks = (async function* () {
      yield new Uint8Array(40).fill(1)
      yield new Uint8Array(40).fill(2)
    })()
    await expect(
      streamStore.putStream('streamed/bad.bin', abortChunks, { expectedSha256: '0'.repeat(64) }),
    ).rejects.toThrow(/BLOB_SHA256_MISMATCH/)
    expect(mock.uploads.size).toBe(0)

    // S3 edge guards: unsafe prefix, virtual-host DNS bucket, HTTP 416 / HTTP 200 getRange slicing,
    // missing UploadPart ETag abort, out-of-range XML code point, invalid Last-Modified, pagination loop
    expect(
      () =>
        new S3BlobStore({
          endpoint: 'https://s3.local.test',
          bucket: 'clinmesh-bucket',
          region: 'auto',
          prefix: '../escape',
          credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
        }),
    ).toThrow(/INVALID_STORAGE_KEY/)

    expect(
      () =>
        new S3BlobStore({
          endpoint: 'https://s3.amazonaws.com',
          bucket: 'Bad_Bucket',
          region: 'us-east-1',
          forcePathStyle: false,
          credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
        }),
    ).toThrow(/INVALID_S3_BUCKET/)

    let missingEtagAborts = 0
    const edgeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.searchParams.get('list-type') === '2') {
        if (url.searchParams.get('prefix') === 'loop/') {
          return new Response(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok-1</NextContinuationToken></ListBucketResult>',
            { status: 200 },
          )
        }
        return new Response(
          '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>bad-cp-&#x110000;.txt</Key><Size>1</Size></Contents></ListBucketResult>',
          { status: 200 },
        )
      }
      if (method === 'HEAD' && url.pathname.endsWith('/bad-date.bin')) {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': '5', 'last-modified': 'not-a-valid-date' },
        })
      }
      if (method === 'GET' && url.pathname.endsWith('/range-416.bin')) {
        return new Response(null, { status: 416 })
      }
      if (method === 'GET' && url.pathname.endsWith('/range-200.bin')) {
        return new Response('ABCDEFGHIJ', { status: 200 })
      }
      if (method === 'POST' && url.searchParams.has('uploads')) {
        return new Response('<InitiateMultipartUploadResult><UploadId>up-no-etag</UploadId></InitiateMultipartUploadResult>', {
          status: 200,
        })
      }
      if (method === 'PUT' && url.searchParams.has('partNumber')) {
        return new Response(null, { status: 200 }) // Missing ETag!
      }
      if (method === 'DELETE' && url.searchParams.has('uploadId')) {
        missingEtagAborts += 1
        return new Response(null, { status: 204 })
      }
      return new Response('NotFound', { status: 404 })
    }

    const edgeStore = new S3BlobStore({
      endpoint: 'https://s3.local.test',
      bucket: 'clinmesh-bucket',
      region: 'auto',
      credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: edgeFetch,
      multipartThresholdBytes: 10,
      multipartPartSizeBytes: 5,
    })

    await expect(edgeStore.getRange('range-416.bin', 50, 60)).rejects.toThrow(RangeError)
    const fullBodySliced = await edgeStore.getRange('range-200.bin', 2, 5)
    expect(new TextDecoder().decode(fullBodySliced.bytes)).toBe('CDEF')
    expect(fullBodySliced.totalLength).toBe(10)

    await expect(edgeStore.put('no-etag.bin', new Uint8Array(12))).rejects.toThrow(/missing ETag/i)
    expect(missingEtagAborts).toBe(1)

    const badDateHead = await edgeStore.head('bad-date.bin')
    expect(badDateHead?.updatedAt).toBeUndefined()

    const outOfRangeCp = await edgeStore.list('xml/')
    expect(outOfRangeCp[0]?.key).toBe('bad-cp-&#x110000;.txt')

    await expect(edgeStore.list('loop/')).rejects.toThrow(/S3_LIST_PAGINATION_LOOP/)
  })
})

describe('clinmesh.pack.v1 pack/unpack, tamper detection, media deduplication, and visibility guard', () => {
  it('packs & unpacks with media deduplication and detects payload/manifest/extra-file tampering', async () => {
    const workDir = makeTempDir('clinmesh-pack-')
    const srcDir = join(workDir, 'src')
    const bundleDir = join(workDir, 'bundle')
    const unpackDir = join(workDir, 'unpacked')
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))

    await mkdir(join(srcDir, 'fhir'), { recursive: true })
    await writeFile(join(srcDir, 'case.json'), JSON.stringify({ caseId: 'c1', chiefComplaint: '胸痛' }), 'utf8')
    await writeFile(join(srcDir, 'fhir', 'patient.ndjson'), '{"resourceType":"Patient","id":"p1"}\n', 'utf8')

    // Two media entries sharing identical DICOM bytes -> stored ONCE in blobStore and never copied into payload/
    const sharedDicomBytes = new TextEncoder().encode('FAKE-DICOM-PIXEL-PAYLOAD-DEDUP')
    const sharedSha = computeSha256Hex(sharedDicomBytes)

    const packed = await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: bundleDir,
      packId: 'clinmesh.case-pack.chest-pain-01',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest(),
      media: [
        { mediaId: 'ct-series-1', bytes: sharedDicomBytes, modality: 'CT', relativeUri: 'media/ct-1.dcm' },
        { mediaId: 'ct-series-1-alias', bytes: sharedDicomBytes, modality: 'CT' },
      ],
      mediaBlobStore: blobStore,
    })

    expect(packed.manifest.payloadFiles.map(f => f.path)).toEqual(['case.json', 'fhir/patient.ndjson'])
    expect(packed.manifest.mediaRefs).toHaveLength(2)
    expect(await blobStore.list('sha256/')).toHaveLength(1)
    expect(await blobStore.verifySha256(contentAddressedBlobKey(sharedSha), sharedSha)).toBe(true)

    // Unpack & verify succeeds
    const unpacked = await unpackAndVerifyBundle(bundleDir, unpackDir)
    expect(unpacked.verifiedFileCount).toBe(2)
    expect(await readFile(join(unpackDir, 'fhir', 'patient.ndjson'), 'utf8')).toContain('"Patient"')

    // Tamper 1: inject unmanifested extra file into payload/
    const roguePath = join(bundleDir, 'payload', 'rogue.txt')
    await writeFile(roguePath, 'injected', 'utf8')
    await expect(verifyBundleDirectory(bundleDir)).rejects.toThrow(/PACK_TAMPER_DETECTED/)
    rmSync(roguePath)

    // Tamper 2: alter 1 byte in a payload file
    await writeFile(join(bundleDir, 'payload', 'case.json'), JSON.stringify({ caseId: 'c1', chiefComplaint: '篡改' }), 'utf8')
    await expect(unpackAndVerifyBundle(bundleDir, join(workDir, 'unpacked-tampered'))).rejects.toThrow(
      /PACK_TAMPER_DETECTED/,
    )

    // Tamper 3: path traversal inside a hand-crafted manifest.json is blocked
    const evilBundleDir = join(workDir, 'evil-bundle')
    await mkdir(join(evilBundleDir, 'payload'), { recursive: true })
    const evilManifest = {
      ...packed.manifest,
      payloadFiles: [
        {
          path: '../escape.txt',
          sha256: computeSha256Hex('evil'),
          byteLength: 4,
          mediaType: 'text/plain',
        },
      ],
    }
    await writeFile(join(evilBundleDir, 'manifest.json'), JSON.stringify(evilManifest), 'utf8')
    await writeFile(join(evilBundleDir, 'checksums.json'), '{}', 'utf8')
    await expect(unpackAndVerifyBundle(evilBundleDir, join(workDir, 'evil-out'))).rejects.toThrow()
  })

  it('enforces assertRemoteVisibilityAllowed hard guard for deidentified-real, controlled-deidentified, and redistribution: false', () => {
    const publicHf: HuggingFaceRemoteConfig = {
      id: 'public-hf',
      label: 'Public HF',
      kind: 'huggingface',
      visibility: 'public',
      repoId: 'clinmesh/public-cases',
      repoType: 'dataset',
      branch: 'main',
    }
    const privateHf: HuggingFaceRemoteConfig = { ...publicHf, id: 'private-hf', visibility: 'private' }
    const publicS3: S3RemoteConfig = {
      id: 'public-r2',
      label: 'Public R2',
      kind: 's3',
      visibility: 'public',
      endpoint: 'https://r2.example.com',
      bucket: 'public-bucket',
      region: 'auto',
    }

    const deidentifiedReal = makeAssetManifest({
      classification: 'public-deidentified',
      origin: 'deidentified-real',
      deidentification: {
        attestedBy: 'steward',
        attestedAt: '2026-12-01T00:00:00Z',
        method: 'Safe Harbor',
        noDirectIdentifiers: true,
      },
    })
    const controlled = makeAssetManifest({
      classification: 'controlled-deidentified',
      origin: 'open-dataset',
      deidentification: {
        attestedBy: 'steward',
        attestedAt: '2026-12-01T00:00:00Z',
        method: 'PhysioNet DUA',
        noDirectIdentifiers: true,
      },
    })
    const nonRedistributable = makeAssetManifest({
      classification: 'reference-licensed',
      origin: 'reference-standard',
      license: { id: 'Proprietary-Ref', redistribution: false },
    })

    for (const restricted of [deidentifiedReal, controlled, nonRedistributable]) {
      for (const pubRemote of [publicHf, publicS3]) {
        let caught: unknown
        try {
          assertRemoteVisibilityAllowed(restricted, pubRemote)
        } catch (err: unknown) {
          caught = err
        }
        expect(caught).toBeInstanceOf(RemoteVisibilityViolationError)
        expect((caught as RemoteVisibilityViolationError).code).toBe('REMOTE_VISIBILITY_VIOLATION')
      }
      // Private remote is allowed
      expect(() => assertRemoteVisibilityAllowed(restricted, privateHf)).not.toThrow()
    }

    // Synthetic & open redistributable assets are allowed on public remotes
    expect(() => assertRemoteVisibilityAllowed(makeAssetManifest(), publicHf)).not.toThrow()

    // Fail-closed: malformed remote config with missing/invalid visibility is rejected
    expect(() =>
      assertRemoteVisibilityAllowed(controlled, {
        ...publicHf,
        visibility: 'unlisted' as unknown as 'public',
      } as ArtifactRemoteConfig),
    ).toThrow()

    // Adapter constructors validate remote config strictly
    expect(
      () =>
        new LocalRemoteAdapter({
          id: '../bad',
          label: 'Bad',
          kind: 'local',
          visibility: 'private',
          rootDir: '/tmp/x',
        }),
    ).toThrow()
    expect(
      () =>
        new S3RemoteAdapter({
          remote: {
            id: 'bad-s3',
            label: 'Bad S3',
            kind: 's3',
            visibility: 'private',
            endpoint: 'https://user:pass@r2.test',
            bucket: 'packs',
            region: 'auto',
          },
          credentials: { kind: 's3', accessKeyId: 'AK', secretAccessKey: 'SK' },
        }),
    ).toThrow()
  })
})

describe('HuggingFace, S3, HTTPS remote adapters & DataPackManager E2E lifecycle', () => {
  it('verifies live HF repo visibility before push (blocking misconfigured public repo) and supports LFS + regular push/pull/list', async () => {
    const workDir = makeTempDir('clinmesh-hf-')
    const srcDir = join(workDir, 'src')
    const bundleDir = join(workDir, 'bundle')
    const pullDir = join(workDir, 'pulled')
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))
    const pulledBlobs = new LocalFsBlobStore(join(workDir, 'pulled-blobs'))

    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'case.json'), JSON.stringify({ id: 'real-deid-1' }), 'utf8')
    const mediaBytes = new Uint8Array(2048).fill(7)

    const restrictedManifest = makeAssetManifest({
      id: 'case.deid.real-01',
      classification: 'controlled-deidentified',
      origin: 'deidentified-real',
      deidentification: {
        attestedBy: 'hospital-irb',
        attestedAt: '2026-12-01T08:00:00Z',
        method: 'IRB-approved Safe Harbor',
        noDirectIdentifiers: true,
      },
    })

    await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: bundleDir,
      packId: 'case.deid.real-01',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: restrictedManifest,
      media: [{ mediaId: 'wsi-tile-0', bytes: mediaBytes, modality: 'WSI' }],
      mediaBlobStore: blobStore,
    })

    const misconfiguredRemote: HuggingFaceRemoteConfig = {
      id: 'hf-team',
      label: 'HF Team Repo',
      kind: 'huggingface',
      visibility: 'private', // Local config mistakenly thinks repo is private...
      repoId: 'clinmesh-team/cases',
      repoType: 'dataset',
      branch: 'main',
    }

    // ...but live HF Hub reports { private: false } -> MUST BLOCK with REMOTE_VISIBILITY_VIOLATION!
    const publicHubMock = createMockHfHubFetch({ isPrivate: false })
    const blockedAdapter = new HuggingFaceRemoteAdapter({
      remote: misconfiguredRemote,
      credentials: { kind: 'huggingface', token: 'hf_test_token' },
      fetchImpl: publicHubMock.fetchImpl,
    })
    await expect(blockedAdapter.pushPack(bundleDir, { mediaBlobStore: blobStore })).rejects.toThrow(
      /REMOTE_VISIBILITY_VIOLATION/,
    )
    expect(publicHubMock.calls.some(c => c.url.includes('/commit/'))).toBe(false)

    // Unexpected / malformed HF repo inspect payloads MUST fail closed before any upload or commit
    for (const badResponse of [
      () => Response.json({ id: 'clinmesh-team/cases' }),
      () => Response.json({ id: 'clinmesh-team/cases', private: 'true' }),
      () => new Response('<html>bad gateway</html>', { status: 200 }),
      () => new Response('Service Unavailable', { status: 503 }),
    ]) {
      const seenPaths: string[] = []
      const failClosedAdapter = new HuggingFaceRemoteAdapter({
        remote: misconfiguredRemote,
        credentials: { kind: 'huggingface', token: 'hf_test_token' },
        fetchImpl: async (input) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
          seenPaths.push(url.pathname)
          return badResponse()
        },
      })
      await expect(failClosedAdapter.pushPack(bundleDir, { mediaBlobStore: blobStore })).rejects.toThrow(
        /HF_REPO_INSPECT_(FAILED|INVALID)/,
      )
      expect(seenPaths).toEqual(['/api/datasets/clinmesh-team/cases'])
    }

    // Verified private HF Hub repo succeeds (LFS upload for 2048B media, regular base64 for smaller JSON files)
    const privateHubMock = createMockHfHubFetch({ isPrivate: true, lfsThreshold: 1500 })
    const privateAdapter = new HuggingFaceRemoteAdapter({
      remote: misconfiguredRemote,
      credentials: { kind: 'huggingface', token: 'hf_test_token' },
      fetchImpl: privateHubMock.fetchImpl,
      lfsThresholdBytes: 1500,
    })
    const pushed = await privateAdapter.pushPack(bundleDir, { mediaBlobStore: blobStore })
    expect(pushed.packId).toBe('case.deid.real-01')
    expect(privateHubMock.lfsBlobs.size).toBe(1)
    expect(privateHubMock.files.size).toBe(4) // manifest.json + checksums.json + case.json + media blob

    const listed = await privateAdapter.listPacks()
    expect(listed.map(p => `${p.packId}@${p.version}`)).toEqual(['case.deid.real-01@1.0.0'])

    const pulled = await privateAdapter.pullPack('case.deid.real-01', '1.0.0', pullDir, {
      mediaBlobStore: pulledBlobs,
      downloadMedia: true,
    })
    expect(pulled.packId).toBe('case.deid.real-01')
    expect(await pulledBlobs.verifySha256(contentAddressedBlobKey(computeSha256Hex(mediaBytes)), computeSha256Hex(mediaBytes))).toBe(true)
  })

  it('supports S3RemoteAdapter deduplicated media push/pull and read-only HttpsReleaseAdapter', async () => {
    const workDir = makeTempDir('clinmesh-s3-https-')
    const srcV1 = join(workDir, 'src-v1')
    const srcV2 = join(workDir, 'src-v2')
    const bundleV1 = join(workDir, 'bundle-v1')
    const bundleV2 = join(workDir, 'bundle-v2')
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))
    await mkdir(srcV1, { recursive: true })
    await mkdir(srcV2, { recursive: true })
    await writeFile(join(srcV1, 'data.json'), '{"v":1}', 'utf8')
    await writeFile(join(srcV2, 'data.json'), '{"v":2}', 'utf8')

    const sharedMedia = new TextEncoder().encode('SHARED-CT-VOLUME-BYTES')
    const sharedSha = computeSha256Hex(sharedMedia)

    await packDirectoryToBundle({
      sourceDir: srcV1,
      outputDir: bundleV1,
      packId: 'demo-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'demo-pack', version: '1.0.0' }),
      media: [{ mediaId: 'ct-1', bytes: sharedMedia, modality: 'CT' }],
      mediaBlobStore: blobStore,
    })
    await packDirectoryToBundle({
      sourceDir: srcV2,
      outputDir: bundleV2,
      packId: 'demo-pack',
      version: '2.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'demo-pack', version: '2.0.0' }),
      media: [{ mediaId: 'ct-1', bytes: sharedMedia, modality: 'CT' }],
      mediaBlobStore: blobStore,
    })

    const mockS3 = createMockS3Fetch()
    const s3Adapter = new S3RemoteAdapter({
      remote: {
        id: 'r2-private',
        label: 'R2',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://r2.test',
        bucket: 'packs',
        region: 'auto',
      },
      credentials: { kind: 's3', accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: mockS3.fetchImpl,
    })

    await s3Adapter.pushPack(bundleV1, { mediaBlobStore: blobStore })
    const mediaPutCountAfterV1 = mockS3.calls.filter(c => c.method === 'PUT' && c.url.includes(sharedSha)).length
    expect(mediaPutCountAfterV1).toBe(1)

    // Pushing v2 with the same media SHA skips re-uploading the media blob!
    await s3Adapter.pushPack(bundleV2, { mediaBlobStore: blobStore })
    const mediaPutCountAfterV2 = mockS3.calls.filter(c => c.method === 'PUT' && c.url.includes(sharedSha)).length
    expect(mediaPutCountAfterV2).toBe(1)

    expect((await s3Adapter.listPacks()).map(p => p.version)).toEqual(['1.0.0', '2.0.0'])

    // Real S3RemoteAdapter.pullPack round-trip including payload verification + media blob download
    const s3PulledBlobs = new LocalFsBlobStore(join(workDir, 's3-pulled-blobs'))
    const s3PulledDir = join(workDir, 's3-pulled-bundle')
    const s3Pulled = await s3Adapter.pullPack('demo-pack', '2.0.0', s3PulledDir, {
      mediaBlobStore: s3PulledBlobs,
      downloadMedia: true,
    })
    expect(s3Pulled.version).toBe('2.0.0')
    expect(await readFile(join(s3PulledDir, 'payload', 'data.json'), 'utf8')).toBe('{"v":2}')
    expect(await s3PulledBlobs.verifySha256(contentAddressedBlobKey(sharedSha), sharedSha)).toBe(true)

    // Read-only HTTPS adapter
    const httpsAdapter = new HttpsReleaseAdapter({
      remote: {
        id: 'gh-rel',
        label: 'GitHub Releases',
        kind: 'https-release',
        visibility: 'public',
        baseUrl: 'https://releases.clinmesh.test/v1',
      },
      fetchImpl: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const rel = url.pathname.replace(/^\/v1\//, '')
        if (rel === 'index.json') {
          return Response.json({ packs: [{ packId: 'demo-pack', version: '1.0.0', packKind: 'case-pack' }] })
        }
        const obj = mockS3.objects.get(rel)
        if (obj === undefined) return new Response('NotFound', { status: 404 })
        const body = new Uint8Array(obj.bytes.byteLength)
        body.set(obj.bytes)
        return new Response(body, { status: 200 })
      },
    })

    await expect(httpsAdapter.pushPack()).rejects.toThrow(/REMOTE_READ_ONLY/)
    expect(await httpsAdapter.listPacks()).toHaveLength(1)
    const pulledHttps = await httpsAdapter.pullPack('demo-pack', '1.0.0', join(workDir, 'https-pulled'))
    expect(pulledHttps.version).toBe('1.0.0')
  })

  it('executes DataPackManager E2E publish -> install -> verify -> activate -> rollback -> GC round-trip', async () => {
    const workDir = makeTempDir('clinmesh-pack-mgr-')
    const catalog = openDataCatalogStore({ databasePath: join(workDir, 'catalog.sqlite') })
    openStores.push(catalog)

    const publisherBlobs = new LocalFsBlobStore(join(workDir, 'pub-blobs'))
    const consumerBlobs = new LocalFsBlobStore(join(workDir, 'consumer-blobs'))
    const credStore = new RemoteCredentialStore({ filePath: join(workDir, 'creds.json'), env: {} })
    const remoteDir = join(workDir, 'remote-local')

    catalog.upsertRemote({
      id: 'local-lan',
      label: 'LAN Archive',
      kind: 'local',
      visibility: 'private',
      rootDir: remoteDir,
    })

    const srcV1 = join(workDir, 'src-v1')
    const srcV2 = join(workDir, 'src-v2')
    const bundleV1 = join(workDir, 'bundle-v1')
    const bundleV2 = join(workDir, 'bundle-v2')
    await mkdir(srcV1, { recursive: true })
    await mkdir(srcV2, { recursive: true })
    await writeFile(join(srcV1, 'hospital.json'), JSON.stringify({ version: '1.0.0' }), 'utf8')
    await writeFile(join(srcV2, 'hospital.json'), JSON.stringify({ version: '2.0.0' }), 'utf8')

    const mediaBytes = new TextEncoder().encode('CASE-MEDIA-V1')
    const mediaSha = computeSha256Hex(mediaBytes)

    await packDirectoryToBundle({
      sourceDir: srcV1,
      outputDir: bundleV1,
      packId: 'cn-renhe-general',
      version: '1.0.0',
      packKind: 'hospital-config-pack',
      assetManifest: makeAssetManifest({
        id: 'cn-renhe-general',
        version: '1.0.0',
        category: 'hospital',
        packKind: 'hospital-config-pack',
      }),
      media: [{ mediaId: 'logo-banner', bytes: mediaBytes, modality: 'PNG' }],
      mediaBlobStore: publisherBlobs,
    })
    await packDirectoryToBundle({
      sourceDir: srcV2,
      outputDir: bundleV2,
      packId: 'cn-renhe-general',
      version: '2.0.0',
      packKind: 'hospital-config-pack',
      assetManifest: makeAssetManifest({
        id: 'cn-renhe-general',
        version: '2.0.0',
        category: 'hospital',
        packKind: 'hospital-config-pack',
      }),
      media: [{ mediaId: 'logo-banner', bytes: mediaBytes, modality: 'PNG' }],
      mediaBlobStore: publisherBlobs,
    })

    const publisherManager = new DataPackManager({
      catalog,
      blobStore: publisherBlobs,
      credentialStore: credStore,
      packsRootDir: join(workDir, 'pub-packs'),
    })
    await publisherManager.publishToRemote({ remoteId: 'local-lan', bundleDir: bundleV1 })
    await publisherManager.publishToRemote({ remoteId: 'local-lan', bundleDir: bundleV2 })

    const consumerManager = new DataPackManager({
      catalog,
      blobStore: consumerBlobs,
      credentialStore: credStore,
      packsRootDir: join(workDir, 'installed-packs'),
    })

    const inst1 = await consumerManager.installFromRemote({
      remoteId: 'local-lan',
      packId: 'cn-renhe-general',
      version: '1.0.0',
      downloadMedia: true,
    })
    const inst2 = await consumerManager.installFromRemote({
      remoteId: 'local-lan',
      packId: 'cn-renhe-general',
      version: '2.0.0',
      downloadMedia: true,
    })
    expect(inst1.registered).toBe(true)
    expect(inst2.version).toBe('2.0.0')

    const report1 = await consumerManager.verifyInstalledPack('cn-renhe-general', '1.0.0', {
      verifyMediaBlobs: true,
    })
    expect(report1.valid).toBe(true)
    expect(report1.verifiedPayloadFiles).toBe(1)
    expect(report1.verifiedMediaBlobs).toBe(1)

    expect((await consumerManager.listInstalledPacks()).map(p => p.version)).toEqual(['1.0.0', '2.0.0'])

    // Activate v1 -> activate v2 -> rollback to v1
    await consumerManager.activatePack({
      scope: 'workspace-default',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
      version: '1.0.0',
    })
    await consumerManager.activatePack({
      scope: 'workspace-default',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
      version: '2.0.0',
    })
    expect(catalog.getActivePack('workspace-default', 'hospital-config-pack', 'cn-renhe-general')?.version).toBe('2.0.0')

    const rolled = await consumerManager.rollbackPack({
      scope: 'workspace-default',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
    })
    expect(rolled.version).toBe('1.0.0')

    // Add an unreferenced orphan blob and run GC
    const orphanBytes = new TextEncoder().encode('ORPHAN-UNREFERENCED-BLOB')
    const orphanKey = contentAddressedBlobKey(computeSha256Hex(orphanBytes))
    await consumerBlobs.put(orphanKey, orphanBytes)

    const dryRunGc = await consumerManager.gcUnreferencedBlobs({ dryRun: true })
    expect(dryRunGc.deletedKeys).toEqual([orphanKey])
    expect(await consumerBlobs.head(orphanKey)).toBeDefined()

    const realGc = await consumerManager.gcUnreferencedBlobs()
    expect(realGc.deletedKeys).toEqual([orphanKey])
    expect(await consumerBlobs.head(orphanKey)).toBeUndefined()
    expect(await consumerBlobs.head(contentAddressedBlobKey(mediaSha))).toBeDefined()

    // Tampering installed payload blocks activation
    await writeFile(join(inst2.payloadDir, 'hospital.json'), '{"tampered":true}', 'utf8')
    const tamperedReport = await consumerManager.verifyInstalledPack('cn-renhe-general', '2.0.0')
    expect(tamperedReport.valid).toBe(false)
    await expect(
      consumerManager.activatePack({
        scope: 'workspace-default',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2.0.0',
      }),
    ).rejects.toThrow(/PACK_ACTIVATION_REJECTED/)
  })

  it('ignores nested payload/manifest.json in listPacks(), fails closed on missing media, validates HF LFS errors, and covers discover/inspect/switch/rogue-file/rollback-swap', async () => {
    const workDir = makeTempDir('clinmesh-hardening-')
    const srcDir = join(workDir, 'src-nested')
    const bundleDir = join(workDir, 'bundle-nested')
    const mediaBytes = new Uint8Array(2048).fill(9)
    const mediaSha = computeSha256Hex(mediaBytes)
    const fullBlobs = new LocalFsBlobStore(join(workDir, 'full-blobs'))
    const emptyBlobs = new LocalFsBlobStore(join(workDir, 'empty-blobs'))

    // Payload intentionally includes a nested `manifest.json` file!
    await mkdir(join(srcDir, 'nested'), { recursive: true })
    await writeFile(join(srcDir, 'manifest.json'), JSON.stringify({ notAPackManifest: true }), 'utf8')
    await writeFile(join(srcDir, 'nested', 'manifest.json'), JSON.stringify({ nested: true }), 'utf8')

    await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: bundleDir,
      packId: 'nested-manifest-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'nested-manifest-pack', version: '1.0.0' }),
      media: [{ mediaId: 'dicom-1', bytes: mediaBytes, modality: 'CT' }],
      mediaBlobStore: fullBlobs,
    })

    // 1. Local, S3, and HF adapters all fail closed with MISSING_MEDIA_BLOB when media is absent locally & remotely
    const localRemote = new LocalRemoteAdapter({
      id: 'local-strict',
      label: 'Local Strict',
      kind: 'local',
      visibility: 'private',
      rootDir: join(workDir, 'local-remote'),
    })
    await expect(localRemote.pushPack(bundleDir, { mediaBlobStore: emptyBlobs })).rejects.toThrow(/MISSING_MEDIA_BLOB/)
    await expect(localRemote.pushPack(bundleDir)).rejects.toThrow(/MISSING_MEDIA_BLOB/)
    await localRemote.pushPack(bundleDir, { mediaBlobStore: fullBlobs })
    // Local listPacks ignores payload/manifest.json and payload/nested/manifest.json!
    expect((await localRemote.listPacks()).map(p => `${p.packId}@${p.version}`)).toEqual(['nested-manifest-pack@1.0.0'])

    const mockS3 = createMockS3Fetch()
    const s3Remote = new S3RemoteAdapter({
      remote: {
        id: 's3-strict',
        label: 'S3 Strict',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://r2.test',
        bucket: 'packs',
        region: 'auto',
      },
      credentials: { kind: 's3', accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: mockS3.fetchImpl,
    })
    await expect(s3Remote.pushPack(bundleDir, { mediaBlobStore: emptyBlobs })).rejects.toThrow(/MISSING_MEDIA_BLOB/)
    await s3Remote.pushPack(bundleDir, { mediaBlobStore: fullBlobs })
    expect((await s3Remote.listPacks()).map(p => `${p.packId}@${p.version}`)).toEqual(['nested-manifest-pack@1.0.0'])

    const mockHf = createMockHfHubFetch({ isPrivate: true, lfsThreshold: 1500 })
    const hfRemote = new HuggingFaceRemoteAdapter({
      remote: {
        id: 'hf-strict',
        label: 'HF Strict',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'clinmesh-org/strict-packs',
        repoType: 'dataset',
        branch: 'main',
        hubBaseUrl: 'https://hub.clinmesh.test',
      },
      credentials: { kind: 'huggingface', token: 'hf_test' },
      fetchImpl: mockHf.fetchImpl,
      lfsThresholdBytes: 1500,
    })
    await expect(hfRemote.pushPack(bundleDir, { mediaBlobStore: emptyBlobs })).rejects.toThrow(/MISSING_MEDIA_BLOB/)
    await hfRemote.pushPack(bundleDir, { mediaBlobStore: fullBlobs })
    expect((await hfRemote.listPacks()).map(p => `${p.packId}@${p.version}`)).toEqual(['nested-manifest-pack@1.0.0'])

    // 2. HF LFS batch response rejects per-object errors, missing upload actions, and non-http(s) hrefs
    const makeLfsErrorAdapter = (batchPayload: unknown) =>
      new HuggingFaceRemoteAdapter({
        remote: {
          id: 'hf-lfs-err',
          label: 'HF LFS Err',
          kind: 'huggingface',
          visibility: 'private',
          repoId: 'clinmesh-org/lfs-test',
          repoType: 'dataset',
          branch: 'main',
        },
        credentials: { kind: 'huggingface', token: 'hf_test' },
        lfsThresholdBytes: 1500,
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'GET' && url.pathname.startsWith('/api/datasets/')) {
            return Response.json({ private: true })
          }
          if (method === 'HEAD') return new Response(null, { status: 404 })
          if (method === 'POST' && url.pathname.includes('/preupload/')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { files: { path: string; size: number }[] }
            return Response.json({
              files: body.files.map(file => ({
                path: file.path,
                uploadMode: file.size >= 1500 ? 'lfs' : 'regular',
              })),
            })
          }
          if (method === 'POST' && url.pathname.endsWith('/info/lfs/objects/batch')) {
            return Response.json(batchPayload)
          }
          return new Response('Unexpected', { status: 500 })
        },
      })

    await expect(
      makeLfsErrorAdapter({
        objects: [{ oid: mediaSha, size: mediaBytes.byteLength, error: { code: 422, message: 'Quota exceeded' } }],
      }).pushPack(bundleDir, { mediaBlobStore: fullBlobs }),
    ).rejects.toThrow(/HF_LFS_OBJECT_ERROR/)

    await expect(
      makeLfsErrorAdapter({
        objects: [{ oid: mediaSha, size: mediaBytes.byteLength, actions: {} }],
      }).pushPack(bundleDir, { mediaBlobStore: fullBlobs }),
    ).rejects.toThrow(/HF_LFS_MISSING_UPLOAD_ACTION/)

    await expect(
      makeLfsErrorAdapter({
        objects: [{ oid: mediaSha, size: mediaBytes.byteLength, actions: { upload: { href: 'file:///etc/passwd' } } }],
      }).pushPack(bundleDir, { mediaBlobStore: fullBlobs }),
    ).rejects.toThrow(/HF_LFS_INVALID_UPLOAD_URL/)

    // 3. DataPackManager: discoverPacks, inspectPack, switchPack, packKind check, rogue payload file, backup-rollback swap
    const catalog = openDataCatalogStore({ databasePath: join(workDir, 'mgr-catalog.sqlite') })
    openStores.push(catalog)
    const credStore = new RemoteCredentialStore({ filePath: join(workDir, 'mgr-creds.json'), env: {} })
    const localArchiveDir = join(workDir, 'mgr-remote')
    catalog.upsertRemote({
      id: 'local-mgr',
      label: 'Local Mgr',
      kind: 'local',
      visibility: 'private',
      rootDir: localArchiveDir,
    })

    const hospASrc = join(workDir, 'hosp-a-src')
    const hospBSrc = join(workDir, 'hosp-b-src')
    const hospABundle = join(workDir, 'hosp-a-bundle')
    const hospBBundle = join(workDir, 'hosp-b-bundle')
    await mkdir(hospASrc, { recursive: true })
    await mkdir(hospBSrc, { recursive: true })
    await writeFile(join(hospASrc, 'config.json'), '{"hospital":"A"}', 'utf8')
    await writeFile(join(hospBSrc, 'config.json'), '{"hospital":"B"}', 'utf8')

    await packDirectoryToBundle({
      sourceDir: hospASrc,
      outputDir: hospABundle,
      packId: 'hospital-a',
      version: '1.0.0',
      packKind: 'hospital-config-pack',
      assetManifest: makeAssetManifest({
        id: 'hospital-a',
        version: '1.0.0',
        category: 'hospital',
        packKind: 'hospital-config-pack',
      }),
    })
    await packDirectoryToBundle({
      sourceDir: hospBSrc,
      outputDir: hospBBundle,
      packId: 'hospital-b',
      version: '1.0.0',
      packKind: 'hospital-config-pack',
      assetManifest: makeAssetManifest({
        id: 'hospital-b',
        version: '1.0.0',
        category: 'hospital',
        packKind: 'hospital-config-pack',
      }),
    })

    const mgr = new DataPackManager({
      catalog,
      blobStore: new LocalFsBlobStore(join(workDir, 'mgr-blobs')),
      credentialStore: credStore,
      packsRootDir: join(workDir, 'mgr-installed'),
    })
    await mgr.publishToRemote({ remoteId: 'local-mgr', bundleDir: hospABundle })
    await mgr.publishToRemote({ remoteId: 'local-mgr', bundleDir: hospBBundle })

    const discovered = await mgr.discoverPacks('local-mgr')
    expect(discovered.map(d => `${d.packId}@${d.version}:${d.installed}`)).toEqual([
      'hospital-a@1.0.0:false',
      'hospital-b@1.0.0:false',
    ])

    const instA = await mgr.installFromRemote({ remoteId: 'local-mgr', packId: 'hospital-a', version: '1.0.0' })
    await mgr.installFromRemote({ remoteId: 'local-mgr', packId: 'hospital-b', version: '1.0.0' })

    // activatePack enforces manifest.packKind === input.packKind
    await expect(
      mgr.activatePack({
        scope: 'ws-main',
        packKind: 'case-pack',
        packId: 'hospital-a',
        version: '1.0.0',
      }),
    ).rejects.toThrow(/PACK_KIND_MISMATCH/)

    await mgr.activatePack({
      scope: 'ws-main',
      packKind: 'hospital-config-pack',
      packId: 'hospital-a',
      version: '1.0.0',
    })

    // switchPack cleanly supersedes hospital-a when activating hospital-b in the same scope
    const switched = await mgr.switchPack({
      scope: 'ws-main',
      packKind: 'hospital-config-pack',
      packId: 'hospital-b',
      version: '1.0.0',
    })
    expect(switched.activated.packId).toBe('hospital-b')
    expect(switched.supersededPacks.map(s => s.packId)).toEqual(['hospital-a'])

    // inspectPack returns full metadata, verification, and activeScopes
    const inspected = await mgr.inspectPack('hospital-b', '1.0.0')
    expect(inspected?.installed).toBe(true)
    expect(inspected?.verification?.valid).toBe(true)
    expect(inspected?.activeScopes.map(s => s.scope)).toEqual(['ws-main'])
    expect(await mgr.inspectPack('nonexistent-pack', '1.0.0')).toBeUndefined()

    // Rogue unmanifested file in payloadDir causes verifyInstalledPack to fail
    const rogueInstalled = join(instA.payloadDir, 'rogue-injected.txt')
    await writeFile(rogueInstalled, 'rogue', 'utf8')
    const rogueReport = await mgr.verifyInstalledPack('hospital-a', '1.0.0')
    expect(rogueReport.valid).toBe(false)
    expect(rogueReport.errors.some(err => err.includes('unmanifested file'))).toBe(true)
    rmSync(rogueInstalled)

    // Safe reinstall backup+rollback: if a failing adapter breaks re-installation of hospital-a, the existing good install remains intact!
    const failingMgr = new DataPackManager({
      catalog,
      blobStore: new LocalFsBlobStore(join(workDir, 'mgr-blobs')),
      credentialStore: credStore,
      packsRootDir: join(workDir, 'mgr-installed'),
      adapterFactory: () => ({
        remote: catalog.getRemote('local-mgr')!,
        pushPack: async () => {
          throw new Error('unused')
        },
        listPacks: async () => [],
        pullPack: async () => {
          throw new Error('SIMULATED_PULL_FAILURE')
        },
      }),
    })
    await expect(
      failingMgr.installFromRemote({ remoteId: 'local-mgr', packId: 'hospital-a', version: '1.0.0' }),
    ).rejects.toThrow(/SIMULATED_PULL_FAILURE/)
    expect((await mgr.verifyInstalledPack('hospital-a', '1.0.0')).valid).toBe(true)

    // 4. pullPack rejects PACK_IDENTITY_MISMATCH across all 4 adapters + HF listPacks URI-encodes pathPrefix
    const wrongIdentityDir = join(workDir, 'wrong-id-remote')
    const fakePackDir = join(wrongIdentityDir, 'packs', 'expected-pack', '1.0.0')
    await mkdir(join(fakePackDir, 'payload'), { recursive: true })
    await writeFile(join(fakePackDir, 'manifest.json'), await readFile(join(hospABundle, 'manifest.json')))
    await writeFile(join(fakePackDir, 'checksums.json'), await readFile(join(hospABundle, 'checksums.json')))
    await writeFile(join(fakePackDir, 'payload', 'config.json'), await readFile(join(hospABundle, 'payload', 'config.json')))

    const mismatchLocal = new LocalRemoteAdapter({
      id: 'mismatch-local',
      label: 'Mismatch Local',
      kind: 'local',
      visibility: 'private',
      rootDir: wrongIdentityDir,
    })
    await expect(
      mismatchLocal.pullPack('expected-pack', '1.0.0', join(workDir, 'pull-mismatch-local')),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)

    const mismatchManifestBytes = new Uint8Array(await readFile(join(hospABundle, 'manifest.json')))
    const mismatchS3Mock = createMockS3Fetch()
    mismatchS3Mock.objects.set('packs/expected-pack/1.0.0/manifest.json', {
      bytes: mismatchManifestBytes,
      contentType: 'application/json',
      metaSha256: computeSha256Hex(mismatchManifestBytes),
      etag: '"m"',
      lastModified: new Date().toUTCString(),
    })
    const mismatchS3 = new S3RemoteAdapter({
      remote: {
        id: 'mismatch-s3',
        label: 'Mismatch S3',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://r2.test',
        bucket: 'packs',
        region: 'auto',
      },
      credentials: { kind: 's3', accessKeyId: 'AK', secretAccessKey: 'SK' },
      fetchImpl: mismatchS3Mock.fetchImpl,
    })
    await expect(
      mismatchS3.pullPack('expected-pack', '1.0.0', join(workDir, 'pull-mismatch-s3')),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)

    const mismatchHfMock = createMockHfHubFetch({ isPrivate: true })
    mismatchHfMock.files.set('team folder/packs/expected-pack/1.0.0/manifest.json', mismatchManifestBytes)
    const mismatchHf = new HuggingFaceRemoteAdapter({
      remote: {
        id: 'mismatch-hf',
        label: 'Mismatch HF',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'clinmesh-org/packs',
        repoType: 'dataset',
        branch: 'main',
        pathPrefix: 'team folder',
      },
      credentials: { kind: 'huggingface', token: 'hf_test' },
      fetchImpl: mismatchHfMock.fetchImpl,
    })
    await expect(
      mismatchHf.pullPack('expected-pack', '1.0.0', join(workDir, 'pull-mismatch-hf')),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)
    await mismatchHf.listPacks()
    expect(mismatchHfMock.calls.some(call => call.url.includes('/tree/main/team%20folder/packs?recursive=true'))).toBe(true)

    const mismatchHttps = new HttpsReleaseAdapter({
      remote: {
        id: 'mismatch-https',
        label: 'Mismatch HTTPS',
        kind: 'https-release',
        visibility: 'public',
        baseUrl: 'https://releases.clinmesh.test/v1',
      },
      fetchImpl: async () => new Response(mismatchManifestBytes, { status: 200 }),
    })
    await expect(
      mismatchHttps.pullPack('expected-pack', '1.0.0', join(workDir, 'pull-mismatch-https')),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)

    // 5. DataPackManager.rollbackPack pre-verifies target BEFORE mutating catalog state
    const hospAV2Src = join(workDir, 'hosp-a-v2-src')
    const hospAV2Bundle = join(workDir, 'hosp-a-v2-bundle')
    await mkdir(hospAV2Src, { recursive: true })
    await writeFile(join(hospAV2Src, 'config.json'), '{"hospital":"A-v2"}', 'utf8')
    await packDirectoryToBundle({
      sourceDir: hospAV2Src,
      outputDir: hospAV2Bundle,
      packId: 'hospital-a',
      version: '2.0.0',
      packKind: 'hospital-config-pack',
      assetManifest: makeAssetManifest({
        id: 'hospital-a',
        version: '2.0.0',
        category: 'hospital',
        packKind: 'hospital-config-pack',
      }),
    })
    await mgr.publishToRemote({ remoteId: 'local-mgr', bundleDir: hospAV2Bundle })
    await mgr.installFromRemote({ remoteId: 'local-mgr', packId: 'hospital-a', version: '2.0.0' })
    await mgr.activatePack({ scope: 'ws-rb', packKind: 'hospital-config-pack', packId: 'hospital-a', version: '1.0.0' })
    await mgr.activatePack({ scope: 'ws-rb', packKind: 'hospital-config-pack', packId: 'hospital-a', version: '2.0.0' })

    // Corrupt target v1.0.0 on disk -> rollbackPack must fail with PACK_ROLLBACK_REJECTED and leave v2.0.0 active!
    await writeFile(join(instA.payloadDir, 'config.json'), '{"corrupted":true}', 'utf8')
    await expect(
      mgr.rollbackPack({ scope: 'ws-rb', packKind: 'hospital-config-pack', packId: 'hospital-a' }),
    ).rejects.toThrow(/PACK_ROLLBACK_REJECTED/)
    expect(catalog.getActivePack('ws-rb', 'hospital-config-pack', 'hospital-a')?.version).toBe('2.0.0')
  })

  it('installFromBundleDir performs manifest-only copy excluding extra unmanifested root files and exportInstalledPackToDir guards against overlapping directories', async () => {
    const workDir = makeTempDir('clinmesh-pack-manifest-only-')
    const srcDir = join(workDir, 'src')
    const bundleDir = join(workDir, 'source-bundle')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'case.json'), JSON.stringify({ id: 'case-1' }), 'utf8')

    await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: bundleDir,
      packId: 'manifest-only-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'manifest-only-pack', version: '1.0.0' }),
    })

    // Plant an extra unmanifested file at the root of sourceBundleDir
    await writeFile(join(bundleDir, 'extra-unmanifested.txt'), 'must-never-be-copied', 'utf8')

    const catalog = openDataCatalogStore({ databasePath: join(workDir, 'catalog.sqlite') })
    openStores.push(catalog)
    const packsRootDir = join(workDir, 'packs')
    const mgr = new DataPackManager({
      catalog,
      blobStore: new LocalFsBlobStore(join(workDir, 'blobs')),
      credentialStore: new RemoteCredentialStore({ filePath: join(workDir, 'creds.json'), env: {} }),
      packsRootDir,
    })

    const installed = await mgr.installFromBundleDir(bundleDir)
    expect(existsSync(join(installed.bundleDir, 'manifest.json'))).toBe(true)
    expect(existsSync(join(installed.bundleDir, 'checksums.json'))).toBe(true)
    expect(existsSync(join(installed.bundleDir, 'payload', 'case.json'))).toBe(true)
    expect(existsSync(join(installed.bundleDir, 'extra-unmanifested.txt'))).toBe(false)

    // exportInstalledPackToDir MUST reject packsRootDir, installDir, and bundleDir BEFORE calling rm()
    for (const badTarget of [packsRootDir, installed.installDir, installed.bundleDir, join(installed.bundleDir, 'sub')]) {
      await expect(
        mgr.exportInstalledPackToDir('manifest-only-pack', '1.0.0', badTarget),
      ).rejects.toThrow(/INVALID_PATH/)
    }
    expect((await mgr.verifyInstalledPack('manifest-only-pack', '1.0.0')).valid).toBe(true)
  })

  it('verifies existing remote S3/HF media before skipping upload and replaces corrupted cached local media across all pull adapters', async () => {
    const workDir = makeTempDir('clinmesh-media-verify-')
    const srcDir = join(workDir, 'src')
    const bundleDir = join(workDir, 'bundle')
    const publisherBlobs = new LocalFsBlobStore(join(workDir, 'pub-blobs'))
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'case.json'), JSON.stringify({ caseId: 'verify-media-1' }), 'utf8')

    const validMedia = new TextEncoder().encode('VALID-DICOM-SERIES-BYTES-0123456789')
    const validSha = computeSha256Hex(validMedia)
    const mediaRelKey = `media/${contentAddressedBlobKey(validSha)}`
    const localBlobKey = contentAddressedBlobKey(validSha)

    await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: bundleDir,
      packId: 'media-verify-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'media-verify-pack', version: '1.0.0' }),
      media: [{ mediaId: 'ct-verify', bytes: validMedia, modality: 'CT' }],
      mediaBlobStore: publisherBlobs,
    })

    // 1. S3 pushPack rejects pre-existing remote media with mismatched SHA metadata, wrong byte length, or corrupted body without SHA headers
    const badMetaS3Mock = createMockS3Fetch()
    badMetaS3Mock.objects.set(mediaRelKey, {
      bytes: new TextEncoder().encode('X'.repeat(validMedia.byteLength)),
      contentType: 'application/octet-stream',
      metaSha256: computeSha256Hex('X'.repeat(validMedia.byteLength)),
      etag: '"bad-meta"',
      lastModified: new Date().toUTCString(),
    })
    const makeS3Adapter = (fetchImpl: typeof fetch) =>
      new S3RemoteAdapter({
        remote: {
          id: 's3-verify',
          label: 'S3 Verify',
          kind: 's3',
          visibility: 'private',
          endpoint: 'https://r2.test',
          bucket: 'packs',
          region: 'auto',
        },
        credentials: { kind: 's3', accessKeyId: 'AK', secretAccessKey: 'SK' },
        fetchImpl,
      })

    await expect(
      makeS3Adapter(badMetaS3Mock.fetchImpl).pushPack(bundleDir, { mediaBlobStore: publisherBlobs }),
    ).rejects.toThrow(/MEDIA_SHA256_MISMATCH/)

    // Wrong byteLength even if metadata were stale
    const badLenS3Mock = createMockS3Fetch()
    badLenS3Mock.objects.set(mediaRelKey, {
      bytes: new TextEncoder().encode('SHORT'),
      contentType: 'application/octet-stream',
      metaSha256: validSha,
      etag: '"short"',
      lastModified: new Date().toUTCString(),
    })
    await expect(
      makeS3Adapter(badLenS3Mock.fetchImpl).pushPack(bundleDir, { mediaBlobStore: publisherBlobs }),
    ).rejects.toThrow(/MEDIA_SHA256_MISMATCH/)

    // Missing SHA metadata on HEAD -> falls back to GET + hash: rejects corrupted body, accepts valid body
    const makeHeaderlessS3Fetch = (storedBytes: Uint8Array) => {
      const inner = createMockS3Fetch()
      inner.objects.set(mediaRelKey, {
        bytes: storedBytes,
        contentType: 'application/octet-stream',
        metaSha256: '',
        etag: '"manual-upload"',
        lastModified: new Date().toUTCString(),
      })
      const wrappedFetch: typeof fetch = async (input, init) => {
        const resp = await inner.fetchImpl(input, init)
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD' && resp.ok) {
          const headers = new Headers(resp.headers)
          headers.delete('x-amz-meta-sha256')
          headers.delete('x-amz-checksum-sha256')
          return new Response(null, { status: 200, headers })
        }
        return resp
      }
      return { wrappedFetch, inner }
    }

    const headerlessCorrupt = makeHeaderlessS3Fetch(new TextEncoder().encode('C'.repeat(validMedia.byteLength)))
    await expect(
      makeS3Adapter(headerlessCorrupt.wrappedFetch).pushPack(bundleDir, { mediaBlobStore: publisherBlobs }),
    ).rejects.toThrow(/MEDIA_SHA256_MISMATCH/)

    const headerlessValid = makeHeaderlessS3Fetch(validMedia)
    await makeS3Adapter(headerlessValid.wrappedFetch).pushPack(bundleDir, { mediaBlobStore: publisherBlobs })
    expect(
      headerlessValid.inner.calls.filter(call => call.method === 'PUT' && call.url.includes(validSha)),
    ).toHaveLength(0)

    // 2. Hugging Face pushPack also rejects pre-existing corrupted remote media blob
    const corruptHfMock = createMockHfHubFetch({ isPrivate: true })
    corruptHfMock.files.set(mediaRelKey, new TextEncoder().encode('CORRUPTED-HF-MEDIA'))
    const corruptHfAdapter = new HuggingFaceRemoteAdapter({
      remote: {
        id: 'hf-verify',
        label: 'HF Verify',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'clinmesh-org/verify-packs',
        repoType: 'dataset',
        branch: 'main',
      },
      credentials: { kind: 'huggingface', token: 'hf_test' },
      fetchImpl: corruptHfMock.fetchImpl,
    })
    await expect(corruptHfAdapter.pushPack(bundleDir, { mediaBlobStore: publisherBlobs })).rejects.toThrow(
      /MEDIA_SHA256_MISMATCH/,
    )

    // 3. All 4 pull adapters verify cached local media with verifySha256 and replace truncated/corrupted local copies
    const seedCorruptedLocalStore = async (name: string) => {
      const store = new LocalFsBlobStore(join(workDir, `corrupt-cache-${name}`))
      await store.put(localBlobKey, new TextEncoder().encode('TRUNCATED'))
      expect(await store.head(localBlobKey)).toBeDefined()
      expect(await store.verifySha256(localBlobKey, validSha)).toBe(false)
      return store
    }

    // 3a. LocalRemoteAdapter
    const localRemote = new LocalRemoteAdapter({
      id: 'local-heal',
      label: 'Local Heal',
      kind: 'local',
      visibility: 'private',
      rootDir: join(workDir, 'local-heal-remote'),
    })
    await localRemote.pushPack(bundleDir, { mediaBlobStore: publisherBlobs })
    const localCache = await seedCorruptedLocalStore('local')
    await localRemote.pullPack('media-verify-pack', '1.0.0', join(workDir, 'pull-local-heal'), {
      mediaBlobStore: localCache,
      downloadMedia: true,
    })
    expect(await localCache.verifySha256(localBlobKey, validSha)).toBe(true)
    expect(await localCache.get(localBlobKey)).toEqual(validMedia)

    // 3b. S3RemoteAdapter
    const cleanS3Mock = createMockS3Fetch()
    const cleanS3Adapter = makeS3Adapter(cleanS3Mock.fetchImpl)
    await cleanS3Adapter.pushPack(bundleDir, { mediaBlobStore: publisherBlobs })
    const s3Cache = await seedCorruptedLocalStore('s3')
    await cleanS3Adapter.pullPack('media-verify-pack', '1.0.0', join(workDir, 'pull-s3-heal'), {
      mediaBlobStore: s3Cache,
      downloadMedia: true,
    })
    expect(await s3Cache.verifySha256(localBlobKey, validSha)).toBe(true)
    expect(await s3Cache.get(localBlobKey)).toEqual(validMedia)

    // 3c. HuggingFaceRemoteAdapter
    const cleanHfMock = createMockHfHubFetch({ isPrivate: true })
    const cleanHfAdapter = new HuggingFaceRemoteAdapter({
      remote: {
        id: 'hf-heal',
        label: 'HF Heal',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'clinmesh-org/heal-packs',
        repoType: 'dataset',
        branch: 'main',
      },
      credentials: { kind: 'huggingface', token: 'hf_test' },
      fetchImpl: cleanHfMock.fetchImpl,
    })
    await cleanHfAdapter.pushPack(bundleDir, { mediaBlobStore: publisherBlobs })
    const hfCache = await seedCorruptedLocalStore('hf')
    await cleanHfAdapter.pullPack('media-verify-pack', '1.0.0', join(workDir, 'pull-hf-heal'), {
      mediaBlobStore: hfCache,
      downloadMedia: true,
    })
    expect(await hfCache.verifySha256(localBlobKey, validSha)).toBe(true)
    expect(await hfCache.get(localBlobKey)).toEqual(validMedia)

    // 3d. HttpsReleaseAdapter
    const httpsHealAdapter = new HttpsReleaseAdapter({
      remote: {
        id: 'https-heal',
        label: 'HTTPS Heal',
        kind: 'https-release',
        visibility: 'public',
        baseUrl: 'https://releases.clinmesh.test/v1',
      },
      fetchImpl: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const rel = url.pathname.replace(/^\/v1\//, '')
        const obj = cleanS3Mock.objects.get(rel)
        if (obj === undefined) return new Response('NotFound', { status: 404 })
        const body = new Uint8Array(obj.bytes.byteLength)
        body.set(obj.bytes)
        return new Response(body, { status: 200 })
      },
    })
    const httpsCache = await seedCorruptedLocalStore('https')
    await httpsHealAdapter.pullPack('media-verify-pack', '1.0.0', join(workDir, 'pull-https-heal'), {
      mediaBlobStore: httpsCache,
      downloadMedia: true,
    })
    expect(await httpsCache.verifySha256(localBlobKey, validSha)).toBe(true)
    expect(await httpsCache.get(localBlobKey)).toEqual(validMedia)
  })

  it('permits byte-identical recovery reinstalls while rejecting non-identical reinstalls of existing immutable pack coordinates', async () => {
    const workDir = makeTempDir('clinmesh-pack-immut-')
    const catalog = openDataCatalogStore({ databasePath: join(workDir, 'catalog.sqlite') })
    openStores.push(catalog)
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))
    const credStore = new RemoteCredentialStore({ filePath: join(workDir, 'creds.json'), env: {} })
    const remoteDir = join(workDir, 'remote')
    catalog.upsertRemote({
      id: 'local-immut',
      label: 'Local Immut',
      kind: 'local',
      visibility: 'private',
      rootDir: remoteDir,
    })

    const srcA = join(workDir, 'src-a')
    const bundleA = join(workDir, 'bundle-a')
    await mkdir(srcA, { recursive: true })
    await writeFile(join(srcA, 'case.json'), JSON.stringify({ payload: 'original' }), 'utf8')
    await packDirectoryToBundle({
      sourceDir: srcA,
      outputDir: bundleA,
      packId: 'immut-case-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'immut-case-pack', version: '1.0.0' }),
      createdAt: '2026-12-03T00:00:00Z',
    })

    const srcB = join(workDir, 'src-b')
    const bundleB = join(workDir, 'bundle-b')
    await mkdir(srcB, { recursive: true })
    await writeFile(join(srcB, 'case.json'), JSON.stringify({ payload: 'modified-different-bytes' }), 'utf8')
    await packDirectoryToBundle({
      sourceDir: srcB,
      outputDir: bundleB,
      packId: 'immut-case-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'immut-case-pack', version: '1.0.0' }),
      createdAt: '2026-12-03T00:00:00Z',
    })

    const mgr = new DataPackManager({
      catalog,
      blobStore,
      credentialStore: credStore,
      packsRootDir: join(workDir, 'packs'),
    })

    const firstInstall = await mgr.installFromBundleDir(bundleA)
    expect((await mgr.verifyInstalledPack('immut-case-pack', '1.0.0')).valid).toBe(true)

    // 1. Corrupt unpacked payload on disk -> byte-identical recovery reinstall from bundleA MUST succeed and heal it!
    await writeFile(join(firstInstall.payloadDir, 'case.json'), '{"corrupt":true}', 'utf8')
    expect((await mgr.verifyInstalledPack('immut-case-pack', '1.0.0')).valid).toBe(false)
    await mgr.installFromBundleDir(bundleA)
    expect((await mgr.verifyInstalledPack('immut-case-pack', '1.0.0')).valid).toBe(true)
    expect(await readFile(join(firstInstall.payloadDir, 'case.json'), 'utf8')).toContain('original')

    // 2. Non-identical reinstall via installFromBundleDir MUST fail with PACK_IMMUTABLE_VERSION_CONFLICT and keep original intact
    await expect(mgr.installFromBundleDir(bundleB)).rejects.toThrow(/PACK_IMMUTABLE_VERSION_CONFLICT/)
    expect(await readFile(join(firstInstall.payloadDir, 'case.json'), 'utf8')).toContain('original')

    // 3. Non-identical reinstall via installFromRemote MUST also fail with PACK_IMMUTABLE_VERSION_CONFLICT
    await mgr.publishToRemote({ remoteId: 'local-immut', bundleDir: bundleB })
    await expect(
      mgr.installFromRemote({ remoteId: 'local-immut', packId: 'immut-case-pack', version: '1.0.0' }),
    ).rejects.toThrow(/PACK_IMMUTABLE_VERSION_CONFLICT/)
    expect(await readFile(join(firstInstall.payloadDir, 'case.json'), 'utf8')).toContain('original')
  })

  it('rejects bundles whose packId/version disagree with assetManifest.id/version across pack, verify, and install', async () => {
    const workDir = makeTempDir('clinmesh-pack-coord-mismatch-')
    const catalog = openDataCatalogStore({ databasePath: join(workDir, 'catalog.sqlite') })
    openStores.push(catalog)
    const blobStore = new LocalFsBlobStore(join(workDir, 'blobs'))
    const credStore = new RemoteCredentialStore({ filePath: join(workDir, 'creds.json'), env: {} })
    const remoteDir = join(workDir, 'remote')
    catalog.upsertRemote({
      id: 'local-coord',
      label: 'Local Coord',
      kind: 'local',
      visibility: 'private',
      rootDir: remoteDir,
    })

    const srcDir = join(workDir, 'src')
    const validBundleDir = join(workDir, 'valid-bundle')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'case.json'), '{"ok":true}', 'utf8')

    // 1. packDirectoryToBundle refuses mismatched assetManifest.id or assetManifest.version BEFORE writing any files/dirs
    const badPackIdDir = join(workDir, 'bad-pack-id')
    await expect(
      packDirectoryToBundle({
        sourceDir: srcDir,
        outputDir: badPackIdDir,
        packId: 'outer-pack',
        version: '1.0.0',
        packKind: 'case-pack',
        assetManifest: makeAssetManifest({ id: 'different-asset', version: '1.0.0' }),
      }),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)
    expect(existsSync(badPackIdDir)).toBe(false)

    const badPackVerDir = join(workDir, 'bad-pack-ver')
    await expect(
      packDirectoryToBundle({
        sourceDir: srcDir,
        outputDir: badPackVerDir,
        packId: 'outer-pack',
        version: '1.0.0',
        packKind: 'case-pack',
        assetManifest: makeAssetManifest({ id: 'outer-pack', version: '2.0.0' }),
      }),
    ).rejects.toThrow(/PACK_IDENTITY_MISMATCH/)
    expect(existsSync(badPackVerDir)).toBe(false)

    // 2. Hand-crafted bundle with matching checksums.json SHA-256 but mismatched assetManifest coordinates MUST fail verification & installation with zero catalog pollution
    const packed = await packDirectoryToBundle({
      sourceDir: srcDir,
      outputDir: validBundleDir,
      packId: 'outer-pack',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeAssetManifest({ id: 'outer-pack', version: '1.0.0' }),
    })

    const craftedManifest = {
      ...packed.manifest,
      assetManifest: {
        ...packed.manifest.assetManifest,
        id: 'rogue-asset',
        version: '9.9.9',
      },
    }
    const craftedManifestJson = `${JSON.stringify(craftedManifest, null, 2)}\n`
    const craftedManifestSha = computeSha256Hex(craftedManifestJson)
    const craftedChecksums = {
      ...packed.checksums,
      manifestSha256: craftedManifestSha,
    }
    await writeFile(join(validBundleDir, 'manifest.json'), craftedManifestJson, 'utf8')
    await writeFile(join(validBundleDir, 'checksums.json'), `${JSON.stringify(craftedChecksums, null, 2)}\n`, 'utf8')

    await expect(verifyBundleDirectory(validBundleDir)).rejects.toThrow(/must match assetManifest\.id/)

    const mgr = new DataPackManager({
      catalog,
      blobStore,
      credentialStore: credStore,
      packsRootDir: join(workDir, 'packs'),
    })
    await expect(mgr.installFromBundleDir(validBundleDir)).rejects.toThrow(/must match assetManifest\.id/)
    expect(catalog.getAsset('outer-pack', '1.0.0')).toBeUndefined()
    expect(catalog.getAsset('rogue-asset', '9.9.9')).toBeUndefined()

    // Also place the crafted bundle directly on the local remote -> installFromRemote MUST reject it too
    const remotePackDir = join(remoteDir, 'packs', 'outer-pack', '1.0.0')
    await mkdir(join(remotePackDir, 'payload'), { recursive: true })
    await writeFile(join(remotePackDir, 'payload', 'case.json'), '{"ok":true}', 'utf8')
    await writeFile(join(remotePackDir, 'manifest.json'), craftedManifestJson, 'utf8')
    await writeFile(join(remotePackDir, 'checksums.json'), `${JSON.stringify(craftedChecksums, null, 2)}\n`, 'utf8')

    await expect(
      mgr.installFromRemote({ remoteId: 'local-coord', packId: 'outer-pack', version: '1.0.0' }),
    ).rejects.toThrow(/must match assetManifest\.id/)
    expect(catalog.getAsset('outer-pack', '1.0.0')).toBeUndefined()
    expect(catalog.getAsset('rogue-asset', '9.9.9')).toBeUndefined()
  })
})
