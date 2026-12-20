const connectivityCodes = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENETDOWN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
])

export function isSourceUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError') return true
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(isSourceUnreachable)
  }
  const code = (error as NodeJS.ErrnoException).code
  return (code !== undefined && connectivityCodes.has(code)) || isSourceUnreachable(error.cause)
}

export class ReferenceSourceUnreachable extends Error {}

export async function fetchLockedArtifact(url: string, allowOffline: boolean): Promise<Response> {
  const downloadTimeout = AbortSignal.timeout(10 * 60_000)
  const connection = new AbortController()
  const timeout = allowOffline
    ? setTimeout(() => connection.abort(new DOMException('Reference source connection timed out', 'TimeoutError')), 8_000)
    : undefined
  try {
    return await fetch(url, { signal: AbortSignal.any([downloadTimeout, connection.signal]) })
  } catch (error) {
    if (!isSourceUnreachable(error)) throw error
    throw new ReferenceSourceUnreachable('无法连接锁定资料源', { cause: error })
  } finally {
    clearTimeout(timeout)
  }
}
