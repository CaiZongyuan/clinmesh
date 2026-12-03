import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export type ByteStreamInput = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>

export const ATOMIC_TEMP_SUFFIX_RE = /\.tmp\.(?:\d+\.)?[0-9a-f-]+$/i

export function isAtomicTempFileName(fileName: string): boolean {
  return ATOMIC_TEMP_SUFFIX_RE.test(fileName)
}

export function computeSha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function computeFileSha256AndSize(
  filePath: string,
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const handle = await open(filePath, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let byteLength = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null)
      if (bytesRead === 0) break
      byteLength += bytesRead
      hash.update(buffer.subarray(0, bytesRead))
    }
    return { sha256: hash.digest('hex'), byteLength }
  } finally {
    await handle.close()
  }
}

export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return (error as { code?: unknown }).code === 'ENOENT'
}

export function isRetryableFsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>(resolvePromise => setTimeout(resolvePromise, ms))
}

export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  maxRetries = 5,
): Promise<void> {
  let attempt = 0
  while (true) {
    try {
      await rename(fromPath, toPath)
      return
    } catch (error: unknown) {
      attempt += 1
      if (!isRetryableFsError(error) || attempt > maxRetries) {
        throw error
      }
      await sleepMs(20 * attempt)
    }
  }
}

export async function atomicWriteFile(
  targetPath: string,
  data: Uint8Array | string,
  options?: { readonly mode?: number; readonly maxRetries?: number },
): Promise<void> {
  const absTarget = resolve(targetPath)
  await mkdir(dirname(absTarget), { recursive: true })
  const tempPath = `${absTarget}.tmp.${process.pid}.${randomUUID()}`

  try {
    await writeFile(tempPath, data, options?.mode !== undefined ? { mode: options.mode } : undefined)
    await renameWithRetry(tempPath, absTarget, options?.maxRetries ?? 5)
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export async function* iterateByteStream(stream: ByteStreamInput): AsyncGenerator<Uint8Array> {
  if (stream instanceof ReadableStream) {
    const reader = stream.getReader()
    try {
      while (true) {
        const result = await reader.read()
        if (result.done) break
        if (result.value !== undefined && result.value.byteLength > 0) {
          yield result.value
        }
      }
    } finally {
      reader.releaseLock()
    }
    return
  }

  for await (const chunk of stream) {
    if (chunk.byteLength > 0) {
      yield chunk
    }
  }
}

export async function atomicWriteStream(
  targetPath: string,
  stream: ByteStreamInput,
  options?: {
    readonly mode?: number
    readonly maxRetries?: number
    readonly expectedSha256?: string
  },
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const absTarget = resolve(targetPath)
  await mkdir(dirname(absTarget), { recursive: true })
  const tempPath = `${absTarget}.tmp.${process.pid}.${randomUUID()}`
  const hash = createHash('sha256')
  let byteLength = 0

  try {
    const handle = await open(tempPath, 'w', options?.mode)
    try {
      for await (const chunk of iterateByteStream(stream)) {
        let offset = 0
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
          offset += bytesWritten
        }
        hash.update(chunk)
        byteLength += chunk.byteLength
      }
    } finally {
      await handle.close()
    }

    const sha256 = hash.digest('hex')
    if (options?.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) {
      throw new Error(
        `BLOB_SHA256_MISMATCH: expected ${options.expectedSha256.toLowerCase()} but computed ${sha256}`,
      )
    }

    await renameWithRetry(tempPath, absTarget, options?.maxRetries ?? 5)
    return { sha256, byteLength }
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export async function openFileReadStream(filePath: string, chunkSize = 64 * 1024): Promise<ReadableStream<Uint8Array>> {
  const handle = await open(filePath, 'r')
  let closed = false

  const closeOnce = async (): Promise<void> => {
    if (closed) return
    closed = true
    await handle.close()
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buf = Buffer.allocUnsafe(chunkSize)
        const { bytesRead } = await handle.read(buf, 0, chunkSize, null)
        if (bytesRead === 0) {
          await closeOnce()
          controller.close()
          return
        }
        const out = new Uint8Array(bytesRead)
        out.set(buf.subarray(0, bytesRead))
        controller.enqueue(out)
      } catch (error: unknown) {
        await closeOnce().catch(() => undefined)
        controller.error(error)
      }
    },
    async cancel() {
      await closeOnce().catch(() => undefined)
    },
  })
}
