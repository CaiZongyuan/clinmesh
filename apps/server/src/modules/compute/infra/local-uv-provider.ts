import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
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
  validateUvBinary,
  type ComputeCollectedOutputs,
  type ComputeExecutionContext,
  type ComputeExecutionHandle,
  type ComputeExecutionStatus,
  type ComputeProvider,
} from '../domain/compute-provider.ts'
import { buildSanitizedComputeEnv } from '../domain/env-sanitizer.ts'
import { appendComputeLogChunk, readComputeJobLogs } from './log-reader.ts'
import { resolveContainedPath } from './output-verifier.ts'

type AllowedLocalEntrypoint = 'uv' | 'python' | 'python3' | 'node'

const ALLOWED_LOCAL_ENTRYPOINTS: Readonly<Record<string, AllowedLocalEntrypoint>> = {
  uv: 'uv',
  python: 'python',
  python3: 'python3',
  node: 'node',
}

function normalizeAllowedEntrypoint(entrypoint: string): AllowedLocalEntrypoint {
  if (hasControlCharacters(entrypoint)) {
    throw new ComputeError(
      'COMPUTE_COMMAND_INVALID',
      'Compute entrypoint must not contain NUL or control characters',
      400,
    )
  }
  const trimmed = entrypoint.trim()
  if (trimmed.length === 0) {
    throw new ComputeError(
      'COMPUTE_COMMAND_INVALID',
      'Compute entrypoint must be a non-empty command',
      400,
    )
  }
  const allowed = ALLOWED_LOCAL_ENTRYPOINTS[trimmed]
  if (allowed === undefined) {
    throw new ComputeError(
      'COMPUTE_ENTRYPOINT_FORBIDDEN',
      `Entrypoint "${entrypoint}" is not permitted in LocalUvProcessProvider (allowed: uv, python, python3, node)`,
      403,
    )
  }
  return allowed
}

function assertSafeArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (arg.includes('\0')) {
      throw new ComputeError(
        'COMPUTE_COMMAND_INVALID',
        'Compute command arguments must not contain NUL bytes',
        400,
      )
    }
  }
}

function probeBinaryVersion(
  binary: string,
  timeoutMs = 3_000,
): Promise<{ readonly available: boolean; readonly version?: string; readonly reason?: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      binary,
      ['--version'],
      { timeout: timeoutMs, shell: false, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) {
          resolvePromise({
            available: false,
            reason: (stderr || error.message).trim() || `Binary "${binary}" unavailable`,
          })
          return
        }
        const versionLine = (stdout || stderr).trim().split(/\r?\n/)[0] ?? 'installed'
        resolvePromise({ available: true, version: versionLine })
      },
    )
  })
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  try {
    child.kill('SIGTERM')
  } catch {
    // Process may already have exited
  }
  if (pid === undefined) return
  if (process.platform === 'win32') {
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { shell: false, windowsHide: true, timeout: 3_000 },
      () => {
        // Best-effort cleanup of Windows child process tree
      },
    )
  } else {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already terminated
        }
      }
    }, 300).unref()
  }
}

interface ActiveUvAttempt {
  readonly child: ChildProcess
  status: ComputeExecutionStatus
  cancelled: boolean
  timedOut: boolean
  timeoutHandle?: ReturnType<typeof setTimeout>
  logQueue: Promise<void>
  readonly donePromise: Promise<void>
}

export interface LocalUvProcessProviderOptions {
  readonly defaultUvBinary?: string
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
  readonly allowedRoots?: readonly string[]
  readonly maxRetainedAttempts?: number
}

/**
 * Local subprocess compute provider (`kind: 'local-uv'`) supporting `uv run --locked`,
 * Python, and explicit Node scripts with strict security boundaries:
 * - Strict entrypoint allowlist (`uv`, `python`, `python3`, `node`), `shell: false`.
 * - Strict `uvBinary` basename allowlist (`uv`, `uv.exe`) validated before both probe and spawn.
 * - `lstatSync` + `realpathSync` containment inside `dataDir` / `runtimeDataDir` for `lockedEnvDir` & `codeRef`.
 * - `--` separator before script paths to block interpreter flag injection.
 * - Sanitized `envAllowlist` + explicit denylist blocking Operational SQLite path & secrets.
 */
export class LocalUvProcessProvider implements ComputeProvider {
  readonly kind = 'local-uv' as const
  readonly #defaultUvBinary: string
  readonly #sourceEnv: Readonly<Record<string, string | undefined>> | undefined
  readonly #allowedRoots: readonly string[]
  readonly #maxRetainedAttempts: number
  readonly #attempts = new Map<string, ActiveUvAttempt>()

  constructor(options?: LocalUvProcessProviderOptions) {
    this.#defaultUvBinary = validateUvBinary(options?.defaultUvBinary ?? 'uv')
    this.#sourceEnv = options?.sourceEnv
    this.#allowedRoots = options?.allowedRoots ?? []
    this.#maxRetainedAttempts = options?.maxRetainedAttempts ?? DEFAULT_MAX_RETAINED_ATTEMPTS
  }

  async capabilities(config?: ComputeTrustProfileConfig): Promise<ComputeProviderCapability> {
    const uvBinary = validateUvBinary(config?.uvBinary ?? this.#defaultUvBinary)
    const probe = await probeBinaryVersion(uvBinary)
    return {
      kind: 'local-uv',
      available: probe.available,
      ...(probe.version !== undefined ? { version: probe.version } : {}),
      ...(probe.reason !== undefined ? { reason: probe.reason } : {}),
      isolationLevel: 'local-process',
      supportsCancel: true,
      supportsStreamingLogs: true,
      allowedUnderProfiles: ['local-trusted'],
    }
  }

  async #resolveCommandAndArgs(context: ComputeExecutionContext): Promise<{
    readonly command: string
    readonly args: readonly string[]
    readonly extraInjectedEnv: Readonly<Record<string, string>>
  }> {
    const { program } = context.spec
    const normalizedEntrypoint = normalizeAllowedEntrypoint(program.entrypoint)
    const uvBinary = validateUvBinary(context.config.uvBinary ?? this.#defaultUvBinary)
    const extraArgs = program.args ?? []
    assertSafeArgs(extraArgs)

    const allowedRoots = context.allowedDataRoots !== undefined && context.allowedDataRoots.length > 0
      ? context.allowedDataRoots
      : this.#allowedRoots

    let validatedCodeRef: string | undefined
    if (program.codeRef !== undefined) {
      if (hasControlCharacters(program.codeRef)) {
        throw new ComputeError(
          'COMPUTE_CODEREF_INVALID',
          'Compute program.codeRef must not contain NUL or control characters',
          400,
        )
      }
      const trimmedCodeRef = program.codeRef.trim()
      if (trimmedCodeRef.length === 0 || trimmedCodeRef.startsWith('-')) {
        throw new ComputeError(
          'COMPUTE_CODEREF_INVALID',
          `Compute program.codeRef "${program.codeRef}" must not be empty or start with "-"`,
          400,
        )
      }
      validatedCodeRef = resolveContainedPath(allowedRoots, trimmedCodeRef, {
        expectedKind: 'file',
        label: 'Compute program.codeRef',
        escapeErrorCode: 'COMPUTE_PATH_ESCAPE',
        missingErrorCode: 'COMPUTE_CODEREF_NOT_FOUND',
        escapeStatus: 403,
        missingStatus: 404,
      })
    }

    let inlineScriptPath: string | undefined
    if (program.inlineScript !== undefined) {
      const filename = normalizedEntrypoint === 'node' ? 'inline-script.mjs' : 'inline-script.py'
      inlineScriptPath = resolve(context.workDir, filename)
      await writeFile(inlineScriptPath, program.inlineScript, 'utf8')
    }

    const scriptTarget = inlineScriptPath ?? validatedCodeRef
    if (scriptTarget === undefined) {
      throw new ComputeError(
        'COMPUTE_SCRIPT_TARGET_REQUIRED',
        'Local uv/process compute jobs must provide either program.codeRef or program.inlineScript',
        400,
      )
    }

    if (program.lockedEnvDir !== undefined) {
      const projectDir = resolveContainedPath(allowedRoots, program.lockedEnvDir.trim(), {
        expectedKind: 'directory',
        label: 'Compute program.lockedEnvDir',
        escapeErrorCode: 'COMPUTE_PATH_ESCAPE',
        missingErrorCode: 'COMPUTE_LOCKED_ENV_NOT_FOUND',
        escapeStatus: 403,
        missingStatus: 404,
      })
      // Keep uv project virtualenvs isolated inside attempt workDir instead of writing .venv into data/
      const extraInjectedEnv = {
        UV_PROJECT_ENVIRONMENT: resolve(context.workDir, '.venv'),
      }
      return {
        command: uvBinary,
        args: ['run', '--locked', '--project', projectDir, 'python', '--', scriptTarget, ...extraArgs],
        extraInjectedEnv,
      }
    }

    if (normalizedEntrypoint === 'uv') {
      return {
        command: uvBinary,
        args: ['run', '--offline', '--no-project', 'python', '--', scriptTarget, ...extraArgs],
        extraInjectedEnv: {},
      }
    }

    if (normalizedEntrypoint === 'node') {
      return {
        command: process.execPath,
        args: ['--', scriptTarget, ...extraArgs],
        extraInjectedEnv: {},
      }
    }

    return {
      command: normalizedEntrypoint,
      args: ['--', scriptTarget, ...extraArgs],
      extraInjectedEnv: {},
    }
  }

  async submit(context: ComputeExecutionContext): Promise<ComputeExecutionHandle> {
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
            path: item.absPath,
            format: item.format,
            classification: item.classification,
            ...(item.nature !== undefined ? { nature: item.nature } : {}),
            ...(item.sha256 !== undefined ? { sha256: item.sha256 } : {}),
          })),
        }, null, 2)}\n`,
        'utf8',
      ),
    ])

    const { command, args, extraInjectedEnv } = await this.#resolveCommandAndArgs(context)
    const childEnv = buildSanitizedComputeEnv(
      context.envAllowlist,
      context.sourceEnv ?? this.#sourceEnv ?? process.env,
      {
        ...extraInjectedEnv,
        CLINMESH_JOB_ID: context.jobId,
        CLINMESH_ATTEMPT_ID: context.attemptId,
        CLINMESH_WORK_DIR: context.workDir,
        CLINMESH_INPUT_DIR: context.inputDir,
        CLINMESH_OUTPUT_DIR: context.outputDir,
        CLINMESH_PARAMS_FILE: paramsFile,
        CLINMESH_INPUTS_FILE: inputsFile,
        PYTHONUNBUFFERED: '1',
      },
    )

    const child = spawn(command, [...args], {
      cwd: context.workDir,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let resolveDone!: () => void
    const donePromise = new Promise<void>((r) => {
      resolveDone = r
    })

    const attemptState: ActiveUvAttempt = {
      child,
      status: {
        state: child.pid !== undefined ? 'running' : 'starting',
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
      },
      cancelled: false,
      timedOut: false,
      logQueue: Promise.resolve(),
      donePromise,
    }
    this.#attempts.set(context.attemptId, attemptState)
    evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)

    if (child.pid !== undefined) {
      context.onProcessStarted?.(child.pid)
      context.onStatusChange?.(attemptState.status)
    }

    const enqueueLog = (stream: 'stdout' | 'stderr', chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      attemptState.logQueue = attemptState.logQueue
        .then(() => appendComputeLogChunk({
          workDir: context.workDir,
          stdoutPath: context.stdoutPath,
          stderrPath: context.stderrPath,
          stream,
          chunk: text,
        }))
        .catch(() => undefined)
    }

    child.stdout?.on('data', (chunk: Buffer) => enqueueLog('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => enqueueLog('stderr', chunk))

    attemptState.timeoutHandle = setTimeout(() => {
      if (attemptState.cancelled || child.exitCode !== null || child.signalCode !== null) return
      attemptState.timedOut = true
      enqueueLog('stderr', `[compute] Job timed out after ${context.timeoutMs}ms; terminating process\n`)
      killProcessTree(child)
    }, context.timeoutMs)
    attemptState.timeoutHandle.unref()

    let finalized = false
    const finalize = async (nextStatus: ComputeExecutionStatus): Promise<void> => {
      if (finalized) return
      finalized = true
      if (attemptState.timeoutHandle !== undefined) {
        clearTimeout(attemptState.timeoutHandle)
      }
      await attemptState.logQueue
      attemptState.status = nextStatus
      context.onStatusChange?.(nextStatus)
      evictFinishedAttempts(this.#attempts, this.#maxRetainedAttempts)
      resolveDone()
    }

    child.on('error', (error: Error) => {
      enqueueLog('stderr', `[compute] Spawn error: ${error.message}\n`)
      void finalize({
        state: 'failed',
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        errorCode: 'COMPUTE_SPAWN_FAILED',
        errorMessage: error.message,
        finishedAt: new Date().toISOString(),
      })
    })

    child.on('close', (code, signal) => {
      const finishedAt = new Date().toISOString()
      if (attemptState.cancelled) {
        void finalize({
          state: 'cancelled',
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          ...(code !== null ? { exitCode: code } : {}),
          errorCode: 'COMPUTE_CANCELLED',
          errorMessage: 'Compute job cancelled by request',
          finishedAt,
        })
        return
      }
      if (attemptState.timedOut) {
        void finalize({
          state: 'failed',
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          ...(code !== null ? { exitCode: code } : {}),
          errorCode: 'COMPUTE_TIMEOUT',
          errorMessage: `Compute job timed out after ${context.timeoutMs}ms`,
          finishedAt,
        })
        return
      }
      if (code === 0) {
        void finalize({
          state: 'completed',
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          exitCode: 0,
          finishedAt,
        })
        return
      }
      void finalize({
        state: 'failed',
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        ...(code !== null ? { exitCode: code } : {}),
        errorCode: 'COMPUTE_NON_ZERO_EXIT',
        errorMessage: signal !== null
          ? `Compute process terminated by signal ${signal}`
          : `Compute process exited with code ${code ?? 1}`,
        finishedAt,
      })
    })

    return {
      jobId: context.jobId,
      attemptId: context.attemptId,
      attemptNumber: context.attemptNumber,
      providerKind: 'local-uv',
      workDir: context.workDir,
      outputDir: context.outputDir,
      stdoutPath: context.stdoutPath,
      stderrPath: context.stderrPath,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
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
    const active = this.#attempts.get(handle.attemptId)
    if (active !== undefined) {
      await active.logQueue
    }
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
    const active = this.#attempts.get(handle.attemptId)
    if (active === undefined) {
      return { cancelled: false, reason: 'Attempt process is not active on this node' }
    }
    if (
      active.status.state === 'completed'
      || active.status.state === 'failed'
      || active.status.state === 'cancelled'
    ) {
      return { cancelled: false, reason: `Attempt already in terminal state "${active.status.state}"` }
    }
    active.cancelled = true
    if (active.timeoutHandle !== undefined) {
      clearTimeout(active.timeoutHandle)
    }
    killProcessTree(active.child)
    await active.donePromise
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

  async close(): Promise<void> {
    const cancellations: Promise<unknown>[] = []
    for (const [attemptId, active] of this.#attempts.entries()) {
      if (active.status.state === 'starting' || active.status.state === 'running') {
        active.cancelled = true
        if (active.timeoutHandle !== undefined) clearTimeout(active.timeoutHandle)
        killProcessTree(active.child)
        cancellations.push(active.donePromise.catch(() => undefined))
      }
      this.#attempts.delete(attemptId)
    }
    await Promise.all(cancellations)
  }
}
