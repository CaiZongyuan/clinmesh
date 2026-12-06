import type {
  ComputeAttemptStatus,
  ComputeJobLogBatch,
  ComputeJobSpec,
  ComputeLogStream,
  ComputeProviderCapability,
  ComputeProviderKind,
  ComputeTrustProfileConfig,
} from '@clinmesh/contracts/compute-job'
import type { DataClassification, DataNature } from '@clinmesh/contracts/data-foundation'

export type ComputeErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503

export const AUTHORIZED_COMPUTE_ROLE_CODES = [
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
] as const

export const DEFAULT_MAX_RETAINED_ATTEMPTS = 200

const ALLOWED_UV_BINARY_BASENAMES = new Set(['uv', 'uv.exe'])

export class ComputeError extends Error {
  readonly code: string
  readonly status: ComputeErrorStatus
  readonly details?: unknown

  constructor(
    code: string,
    message: string,
    status: ComputeErrorStatus = 400,
    details?: unknown,
  ) {
    super(message)
    this.name = 'ComputeError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export interface AuthorizedInputFile {
  readonly assetId: string
  readonly version: string
  readonly absPath: string
  readonly sha256?: string
  readonly format: string
  readonly classification: DataClassification
  readonly nature?: DataNature
}

export interface ComputeExecutionHandle {
  readonly jobId: string
  readonly attemptId: string
  readonly attemptNumber: number
  readonly providerKind: ComputeProviderKind
  readonly workDir: string
  readonly outputDir: string
  readonly stdoutPath: string
  readonly stderrPath: string
  readonly pid?: number
  readonly containerId?: string
  readonly externalRef?: string
}

export interface ComputeExecutionStatus {
  readonly state: ComputeAttemptStatus
  readonly pid?: number
  readonly exitCode?: number
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly finishedAt?: string
}

export interface ComputeCollectedOutputs {
  readonly outputDir: string
  readonly manifestPath?: string
  readonly manifestKind?: 'clinmesh.job-output.v1' | 'clinmesh.recipe-output.v1'
}

export interface ComputeExecutionContext {
  readonly jobId: string
  readonly attemptId: string
  readonly attemptNumber: number
  readonly workspaceId: string
  readonly spec: ComputeJobSpec
  readonly workDir: string
  readonly inputDir: string
  readonly outputDir: string
  readonly stdoutPath: string
  readonly stderrPath: string
  readonly authorizedInputs: readonly AuthorizedInputFile[]
  readonly timeoutMs: number
  readonly envAllowlist: readonly string[]
  readonly config: ComputeTrustProfileConfig
  readonly allowedDataRoots?: readonly string[]
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
  readonly onProcessStarted?: (pid: number) => void
  readonly onStatusChange?: (status: ComputeExecutionStatus) => void
}

export interface ComputeProvider {
  readonly kind: ComputeProviderKind
  capabilities(config?: ComputeTrustProfileConfig): Promise<ComputeProviderCapability>
  submit(context: ComputeExecutionContext): Promise<ComputeExecutionHandle>
  status(handle: ComputeExecutionHandle): Promise<ComputeExecutionStatus>
  logs(
    handle: ComputeExecutionHandle,
    cursor?: number,
    options?: {
      readonly limit?: number
      readonly stream?: ComputeLogStream
    },
  ): Promise<ComputeJobLogBatch>
  cancel(handle: ComputeExecutionHandle): Promise<{ readonly cancelled: boolean; readonly reason?: string }>
  collect(handle: ComputeExecutionHandle): Promise<ComputeCollectedOutputs>
}

export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Validates `config.uvBinary` against strict basename allowlist (`uv`, `uv.exe`)
 * and rejects NUL/control chars, leading dashes, and traversal segments.
 */
export function validateUvBinary(uvBinary: string): string {
  if (hasControlCharacters(uvBinary)) {
    throw new ComputeError(
      'COMPUTE_UV_BINARY_INVALID',
      'Configured uvBinary must not contain NUL or control characters',
      400,
    )
  }
  const trimmed = uvBinary.trim()
  if (trimmed.length === 0 || trimmed.startsWith('-')) {
    throw new ComputeError(
      'COMPUTE_UV_BINARY_INVALID',
      'Configured uvBinary must be a non-empty binary name or path',
      400,
    )
  }
  const segments = trimmed.split(/[\\/]/)
  if (segments.some(seg => seg === '..')) {
    throw new ComputeError(
      'COMPUTE_UV_BINARY_INVALID',
      `Configured uvBinary "${uvBinary}" must not contain parent directory traversal segments`,
      400,
    )
  }
  const base = (segments[segments.length - 1] ?? '').toLowerCase()
  if (!ALLOWED_UV_BINARY_BASENAMES.has(base)) {
    throw new ComputeError(
      'COMPUTE_UV_BINARY_INVALID',
      `Configured uvBinary "${uvBinary}" is forbidden (basename must be "uv" or "uv.exe")`,
      403,
    )
  }
  return trimmed
}

/**
 * Evicts oldest terminal attempt entries once a provider's in-memory attempt map
 * exceeds `maxRetained`, preventing unbounded memory growth.
 */
export function evictFinishedAttempts<T extends { readonly status: ComputeExecutionStatus }>(
  attempts: Map<string, T>,
  maxRetained = DEFAULT_MAX_RETAINED_ATTEMPTS,
): void {
  const cap = Math.max(0, maxRetained)
  if (attempts.size <= cap) return
  for (const [attemptId, entry] of attempts.entries()) {
    if (attempts.size <= cap) break
    if (
      entry.status.state === 'completed'
      || entry.status.state === 'failed'
      || entry.status.state === 'cancelled'
    ) {
      attempts.delete(attemptId)
    }
  }
}
