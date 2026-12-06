import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import {
  COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
  type ComputeJobLogBatch,
  type ComputeLogStream,
  type ComputeProviderCapability,
  type ComputeTrustProfileConfig,
} from '@clinmesh/contracts/compute-job'
import {
  ComputeError,
  DEFAULT_MAX_RETAINED_ATTEMPTS,
  evictFinishedAttempts,
  hasControlCharacters,
  type ComputeCollectedOutputs,
  type ComputeExecutionContext,
  type ComputeExecutionHandle,
  type ComputeExecutionStatus,
  type ComputeProvider,
} from '../domain/compute-provider.ts'
import { buildSanitizedComputeEnv } from '../domain/env-sanitizer.ts'
import { appendComputeLogChunk, readComputeJobLogs } from './log-reader.ts'

export interface ContainerCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type ContainerCommandRunner = (
  binary: 'docker' | 'podman',
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) => Promise<ContainerCommandResult>

function extractNumericExitCode(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number') {
    return error.code
  }
  return 1
}

function defaultContainerCommandRunner(
  binary: 'docker' | 'podman',
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
): Promise<ContainerCommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      binary,
      [...args],
      {
        timeout: options?.timeoutMs ?? 15_000,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          resolvePromise({
            exitCode: extractNumericExitCode(error),
            stdout: stdout ?? '',
            stderr: (stderr || error.message).trim(),
          })
          return
        }
        resolvePromise({
          exitCode: 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        })
      },
    )
  })
}

const DEFAULT_CONTAINER_IMAGE = 'ghcr.io/astral-sh/uv:python3.12-bookworm-slim'
const DEFAULT_CONTAINER_MEMORY_MB = 2_048
const DEFAULT_CONTAINER_CPUS = 2
const DEFAULT_NON_ROOT_USER = '65532:65532'
const CONTAINER_NAME_SAFE_RE = /[^a-zA-Z0-9_.-]/g

export interface BuiltContainerInvocation {
  readonly binary: 'docker' | 'podman'
  readonly args: readonly string[]
  readonly containerName: string
}

export interface BuildContainerRunArgsOptions {
  readonly inlineScriptFilename?: string
  readonly pullPolicy?: 'never' | 'missing'
  readonly allowedImages?: readonly string[]
}

/**
 * Pure helper constructing hardened detached OCI `docker`/`podman` invocation arguments:
 * - `--user=65532:65532` (non-root execution)
 * - `--pull=never` by default (fail-closed against implicit host-side image pull egress;
 *   `'missing'` permitted only when explicitly configured AND image matches `allowedImages`)
 * - `--network=none` (zero network egress)
 * - `--read-only` root filesystem + bounded `--tmpfs`
 * - `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=256`
 * - `--memory` & `--cpus` resource limits
 * - Read-only input mount (`:ro`), writable output mount (`:rw`), NEVER Operational SQLite
 * - Only explicitly allowlisted, non-secret env vars forwarded
 */
export function buildContainerRunArgs(
  context: ComputeExecutionContext,
  binary: 'docker' | 'podman',
  options?: BuildContainerRunArgsOptions,
): BuiltContainerInvocation {
  const image = (context.spec.program.containerImage ?? DEFAULT_CONTAINER_IMAGE).trim()
  if (image.length === 0 || image.startsWith('-') || /\s/.test(image) || hasControlCharacters(image)) {
    throw new ComputeError('CONTAINER_IMAGE_INVALID', `Invalid container image "${image}"`, 400)
  }

  const allowedImages = options?.allowedImages
  if (allowedImages !== undefined && !allowedImages.includes(image)) {
    throw new ComputeError(
      'CONTAINER_IMAGE_NOT_ALLOWED',
      `Container image "${image}" is not in the configured image allowlist`,
      403,
    )
  }

  const requestedPullPolicy = options?.pullPolicy ?? 'never'
  if (requestedPullPolicy === 'missing' && (allowedImages === undefined || !allowedImages.includes(image))) {
    throw new ComputeError(
      'CONTAINER_IMAGE_NOT_ALLOWED',
      'pullPolicy "missing" requires an explicit allowedImages allowlist containing the target image',
      403,
    )
  }

  const rawEntrypoint = context.spec.program.entrypoint
  if (hasControlCharacters(rawEntrypoint)) {
    throw new ComputeError(
      'COMPUTE_COMMAND_INVALID',
      'Container entrypoint must not contain NUL or control characters',
      400,
    )
  }
  const entrypoint = rawEntrypoint.trim()
  if (entrypoint.length === 0) {
    throw new ComputeError(
      'COMPUTE_COMMAND_INVALID',
      'Container entrypoint must be a non-empty string',
      400,
    )
  }
  if (context.spec.program.args !== undefined) {
    for (const arg of context.spec.program.args) {
      if (arg.includes('\0')) {
        throw new ComputeError(
          'COMPUTE_COMMAND_INVALID',
          'Container arguments must not contain NUL bytes',
          400,
        )
      }
    }
  }

  const memoryMb = context.spec.maxMemoryMb ?? DEFAULT_CONTAINER_MEMORY_MB
  const cpus = context.spec.program.cpus ?? DEFAULT_CONTAINER_CPUS
  const containerName = `clinmesh-job-${context.jobId}-${context.attemptNumber}`
    .replace(CONTAINER_NAME_SAFE_RE, '-')
    .slice(0, 63)

  const sanitizedEnv = buildSanitizedComputeEnv(
    context.envAllowlist,
    context.sourceEnv ?? process.env,
    {},
  )

  const args: string[] = [
    'run',
    '--detach',
    '--name',
    containerName,
    `--pull=${requestedPullPolicy}`,
    `--user=${DEFAULT_NON_ROOT_USER}`,
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=256',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    `--memory=${memoryMb}m`,
    `--cpus=${cpus}`,
    '--volume',
    `${resolve(context.inputDir)}:/workspace/inputs:ro`,
    '--volume',
    `${resolve(context.outputDir)}:/workspace/outputs:rw`,
    '--volume',
    `${resolve(context.workDir)}:/workspace/work:ro`,
    '--workdir',
    '/workspace/work',
    '-e',
    `CLINMESH_JOB_ID=${context.jobId}`,
    '-e',
    'CLINMESH_INPUT_DIR=/workspace/inputs',
    '-e',
    'CLINMESH_OUTPUT_DIR=/workspace/outputs',
    '-e',
    'CLINMESH_WORK_DIR=/workspace/work',
    '-e',
    'CLINMESH_PARAMS_FILE=/workspace/work/params.json',
    '-e',
    'CLINMESH_INPUTS_FILE=/workspace/work/inputs.json',
  ]

  // Only forward explicitly allowlisted env variables (never host PATH/SystemRoot/secrets into Linux container)
  for (const key of context.envAllowlist) {
    const val = sanitizedEnv[key]
    if (val !== undefined) {
      args.push('-e', `${key}=${val}`)
    }
  }

  args.push(image)
  args.push(entrypoint)
  if (options?.inlineScriptFilename !== undefined) {
    args.push(`/workspace/work/${options.inlineScriptFilename}`)
  }
  if (context.spec.program.args !== undefined) {
    args.push(...context.spec.program.args)
  }

  return { binary, args, containerName }
}

interface ActiveContainerAttempt {
  readonly binary: 'docker' | 'podman'
  readonly containerId: string
  status: ComputeExecutionStatus
  cancelled: boolean
  readonly donePromise: Promise<void>
}

export interface ContainerIsolatedProviderOptions {
  readonly commandRunner?: ContainerCommandRunner
  readonly pollIntervalMs?: number
  readonly pullPolicy?: 'never' | 'missing'
  readonly allowedImages?: readonly string[]
  readonly maxRetainedAttempts?: number
}

/**
 * Hardened OCI container compute provider (`kind: 'container-isolated'`) supporting
 * detached `docker` or `podman` execution with `--user=65532:65532`, `--pull=never`,
 * `--network=none`, `--read-only`, read-only input mount, and writable output mount.
 */
export class ContainerIsolatedProvider implements ComputeProvider {
  readonly kind = 'container-isolated' as const
  readonly #runCommand: ContainerCommandRunner
  readonly #pollIntervalMs: number
  readonly #pullPolicy: 'never' | 'missing'
  readonly #allowedImages: readonly string[] | undefined
  readonly #maxRetainedAttempts: number
  readonly #attempts = new Map<string, ActiveContainerAttempt>()

  constructor(options?: ContainerIsolatedProviderOptions) {
    this.#runCommand = options?.commandRunner ?? defaultContainerCommandRunner
    this.#pollIntervalMs = options?.pollIntervalMs ?? 250
    this.#pullPolicy = options?.pullPolicy ?? 'never'
    this.#allowedImages = options?.allowedImages
    this.#maxRetainedAttempts = options?.maxRetainedAttempts ?? DEFAULT_MAX_RETAINED_ATTEMPTS
  }

  async #detectRuntime(preferred?: 'docker' | 'podman'): Promise<{
    readonly binary?: 'docker' | 'podman'
    readonly version?: string
    readonly reason?: string
  }> {
    const candidates: readonly ('docker' | 'podman')[] = preferred === 'podman'
      ? ['podman', 'docker']
      : preferred === 'docker'
        ? ['docker', 'podman']
        : ['docker', 'podman']

    const errors: string[] = []
    for (const binary of candidates) {
      const res = await this.#runCommand(binary, ['--version'], { timeoutMs: 3_000 })
      if (res.exitCode === 0) {
        const versionLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] ?? binary
        return { binary, version: versionLine }
      }
      errors.push(`${binary}: ${res.stderr || `exit ${res.exitCode}`}`)
    }
    return {
      reason: `Neither docker nor podman is available (${errors.join('; ')})`,
    }
  }

  async capabilities(config?: ComputeTrustProfileConfig): Promise<ComputeProviderCapability> {
    const detected = await this.#detectRuntime(config?.containerRuntime)
    return {
      kind: 'container-isolated',
      available: detected.binary !== undefined,
      ...(detected.version !== undefined ? { version: detected.version } : {}),
      ...(detected.reason !== undefined ? { reason: detected.reason } : {}),
      isolationLevel: 'oci-container',
      supportsCancel: true,
      supportsStreamingLogs: true,
      maxRecommendedMemoryMb: 16_384,
      allowedUnderProfiles: ['local-trusted', 'container-isolated'],
    }
  }

  async submit(context: ComputeExecutionContext): Promise<ComputeExecutionHandle> {
    const detected = await this.#detectRuntime(context.config.containerRuntime)
    if (detected.binary === undefined) {
      throw new ComputeError(
        'CONTAINER_RUNTIME_UNAVAILABLE',
        detected.reason ?? 'No OCI container runtime (docker/podman) is available on this host',
        503,
      )
    }

    const paramsFile = resolve(context.workDir, 'params.json')
    const inputsFile = resolve(context.workDir, 'inputs.json')
    await Promise.all([
      writeFile(paramsFile, `${JSON.stringify(context.spec.parameters, null, 2)}\n`, 'utf8'),
      writeFile(
        inputsFile,
        `${JSON.stringify({
          jobId: context.jobId,
          inputs: context.authorizedInputs.map(item => ({
            assetId: item.assetId,
            version: item.version,
            path: `/workspace/inputs/${basename(item.absPath)}`,
            format: item.format,
            classification: item.classification,
            ...(item.nature !== undefined ? { nature: item.nature } : {}),
            ...(item.sha256 !== undefined ? { sha256: item.sha256 } : {}),
          })),
        }, null, 2)}\n`,
        'utf8',
      ),
    ])

    let inlineScriptFilename: string | undefined
    if (context.spec.program.inlineScript !== undefined) {
      inlineScriptFilename = context.spec.program.entrypoint.trim() === 'node'
        ? 'inline-script.mjs'
        : 'inline-script.py'
      await writeFile(resolve(context.workDir, inlineScriptFilename), context.spec.program.inlineScript, 'utf8')
    }

    const invocation = buildContainerRunArgs(context, detected.binary, {
      ...(inlineScriptFilename !== undefined ? { inlineScriptFilename } : {}),
      pullPolicy: this.#pullPolicy,
      ...(this.#allowedImages !== undefined ? { allowedImages: this.#allowedImages } : {}),
    })

    const started = await this.#runCommand(invocation.binary, invocation.args, { timeoutMs: 30_000 })
    if (started.exitCode !== 0) {
      throw new ComputeError(
        'CONTAINER_LAUNCH_FAILED',
        `Failed to start isolated container via ${invocation.binary}: ${started.stderr || started.stdout || `exit ${started.exitCode}`}`,
        500,
      )
    }

    const containerId = started.stdout.trim().split(/\r?\n/)[0]?.trim() || invocation.containerName

    const handle: ComputeExecutionHandle = {
      jobId: context.jobId,
      attemptId: context.attemptId,
      attemptNumber: context.attemptNumber,
      providerKind: 'container-isolated',
      workDir: context.workDir,
      outputDir: context.outputDir,
      stdoutPath: context.stdoutPath,
      stderrPath: context.stderrPath,
      containerId,
    }

    let resolveDone!: () => void
    const donePromise = new Promise<void>((r) => {
      resolveDone = r
    })

    const state: ActiveContainerAttempt = {
      binary: invocation.binary,
      containerId,
      status: { state: 'running' },
      cancelled: false,
      donePromise,
    }
    this.#attempts.set(context.attemptId, state)
    evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
    context.onStatusChange?.(state.status)

    void this.#monitorContainer(context, state, resolveDone)
    return handle
  }

  async #monitorContainer(
    context: ComputeExecutionContext,
    state: ActiveContainerAttempt,
    resolveDone: () => void,
  ): Promise<void> {
    const deadline = Date.now() + context.timeoutMs
    try {
      while (!state.cancelled) {
        if (Date.now() >= deadline) {
          await this.#runCommand(state.binary, ['rm', '-f', state.containerId], { timeoutMs: 10_000 })
          await appendComputeLogChunk({
            workDir: context.workDir,
            stdoutPath: context.stdoutPath,
            stderrPath: context.stderrPath,
            stream: 'stderr',
            chunk: `[container] Timed out after ${context.timeoutMs}ms; removed container ${state.containerId}\n`,
          })
          state.status = {
            state: 'failed',
            errorCode: 'COMPUTE_TIMEOUT',
            errorMessage: `Isolated container timed out after ${context.timeoutMs}ms`,
            finishedAt: new Date().toISOString(),
          }
          context.onStatusChange?.(state.status)
          return
        }

        const inspect = await this.#runCommand(
          state.binary,
          ['inspect', '--format', '{{.State.Running}}|{{.State.ExitCode}}', state.containerId],
          { timeoutMs: 5_000 },
        )

        if (inspect.exitCode !== 0) {
          state.status = {
            state: 'failed',
            errorCode: 'CONTAINER_INSPECT_FAILED',
            errorMessage: inspect.stderr || 'Unable to inspect container state',
            finishedAt: new Date().toISOString(),
          }
          context.onStatusChange?.(state.status)
          return
        }

        const [runningStr, exitCodeStr] = inspect.stdout.trim().split('|')
        if (runningStr === 'false') {
          const logsRes = await this.#runCommand(state.binary, ['logs', state.containerId], { timeoutMs: 10_000 })
          if (logsRes.stdout.length > 0) {
            await appendComputeLogChunk({
              workDir: context.workDir,
              stdoutPath: context.stdoutPath,
              stderrPath: context.stderrPath,
              stream: 'stdout',
              chunk: logsRes.stdout,
            })
          }
          if (logsRes.stderr.length > 0) {
            await appendComputeLogChunk({
              workDir: context.workDir,
              stdoutPath: context.stdoutPath,
              stderrPath: context.stderrPath,
              stream: 'stderr',
              chunk: logsRes.stderr,
            })
          }
          await this.#runCommand(state.binary, ['rm', '-f', state.containerId], { timeoutMs: 5_000 })

          const exitCode = Number.parseInt(exitCodeStr ?? '1', 10)
          const finishedAt = new Date().toISOString()
          state.status = exitCode === 0
            ? { state: 'completed', exitCode: 0, finishedAt }
            : {
                state: 'failed',
                exitCode: Number.isFinite(exitCode) ? exitCode : 1,
                errorCode: 'COMPUTE_NON_ZERO_EXIT',
                errorMessage: `Isolated container exited with code ${exitCode}`,
                finishedAt,
              }
          context.onStatusChange?.(state.status)
          return
        }

        await new Promise(r => setTimeout(r, this.#pollIntervalMs))
      }

      state.status = {
        state: 'cancelled',
        errorCode: 'COMPUTE_CANCELLED',
        errorMessage: 'Isolated container cancelled by request',
        finishedAt: new Date().toISOString(),
      }
      context.onStatusChange?.(state.status)
    } finally {
      evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
      resolveDone()
    }
  }

  async status(handle: ComputeExecutionHandle): Promise<ComputeExecutionStatus> {
    return this.#attempts.get(handle.attemptId)?.status ?? { state: 'failed', errorCode: 'ATTEMPT_UNKNOWN' }
  }

  async logs(
    handle: ComputeExecutionHandle,
    cursor = 0,
    options?: { readonly limit?: number; readonly stream?: ComputeLogStream },
  ): Promise<ComputeJobLogBatch> {
    return readComputeJobLogs({
      jobId: handle.jobId,
      attemptNumber: handle.attemptNumber,
      workDir: handle.workDir,
      stdoutPath: handle.stdoutPath,
      stderrPath: handle.stderrPath,
      cursor,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.stream !== undefined ? { stream: options.stream } : {}),
    })
  }

  async cancel(handle: ComputeExecutionHandle): Promise<{ readonly cancelled: boolean; readonly reason?: string }> {
    const state = this.#attempts.get(handle.attemptId)
    if (state === undefined) return { cancelled: false, reason: 'Container attempt not found' }
    if (state.status.state === 'completed' || state.status.state === 'failed' || state.status.state === 'cancelled') {
      return { cancelled: false, reason: `Attempt already in terminal state "${state.status.state}"` }
    }
    state.cancelled = true
    await this.#runCommand(state.binary, ['rm', '-f', state.containerId], { timeoutMs: 10_000 })
    await state.donePromise
    return { cancelled: true }
  }

  async collect(handle: ComputeExecutionHandle): Promise<ComputeCollectedOutputs> {
    evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
    const jobManifest = resolve(handle.outputDir, 'job-output.json')
    if (existsSync(jobManifest)) {
      return {
        outputDir: handle.outputDir,
        manifestPath: jobManifest,
        manifestKind: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      }
    }
    const recipeManifest = resolve(handle.outputDir, 'recipe-output.json')
    if (existsSync(recipeManifest)) {
      return {
        outputDir: handle.outputDir,
        manifestPath: recipeManifest,
        manifestKind: 'clinmesh.recipe-output.v1',
      }
    }
    return { outputDir: handle.outputDir }
  }

  async waitForAttempt(attemptId: string): Promise<void> {
    await this.#attempts.get(attemptId)?.donePromise
  }
}
