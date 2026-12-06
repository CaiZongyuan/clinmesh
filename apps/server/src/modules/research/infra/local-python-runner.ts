import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import {
  experimentOutputPayloadSchema,
  type ExperimentOutputPayload,
  type LockedDatasetEntry,
} from '@clinmesh/contracts/research-studio'
import {
  canonicalJsonStringify,
  normalizeMetricsForReproducibilityHash,
} from '../domain/independent-verifier.ts'

export interface LocalPythonExecutionResult {
  readonly outputs: ExperimentOutputPayload
  readonly primaryMetricsHash: string
  readonly rerunMetricsHash: string
  readonly runnerCommand: string
  readonly stdout: string
  readonly stderr: string
}

const MAX_STDIO_BYTES = 4 * 1024 * 1024
const MAX_OUTPUT_FILE_BYTES = 16 * 1024 * 1024

const ALLOWED_ENV_KEYS: readonly string[] = [
  'PATH',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CACHE_HOME',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
  'LANG',
  'LC_ALL',
]

const FORBIDDEN_UV_CONFIG_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'NUL byte', pattern: /\0/ },
  { label: 'backslash or TOML escape sequence', pattern: /\\/ },
  { label: 'parent directory traversal ("..")', pattern: /\.\./ },
  { label: 'file:// URI', pattern: /file:/i },
  { label: '[tool.uv.sources] section', pattern: /\[\s*["']?tool["']?\s*\.\s*["']?uv["']?\s*\.\s*["']?sources["']?\b/i },
  { label: 'tool.uv.sources dotted key', pattern: /^\s*["']?tool["']?\s*\.\s*["']?uv["']?\s*\.\s*["']?sources["']?\b/im },
  { label: '[tool.uv.index] section', pattern: /\[\s*\[?\s*["']?tool["']?\s*\.\s*["']?uv["']?\s*\.\s*["']?index["']?\b/i },
  { label: 'tool.uv.index dotted key', pattern: /^\s*["']?tool["']?\s*\.\s*["']?uv["']?\s*\.\s*["']?index["']?\b/im },
  { label: '[build-system] section', pattern: /\[\s*["']?build-system["']?\s*\]/i },
  { label: 'build-system dotted key', pattern: /^\s*["']?build-system["']?\b/im },
  { label: 'backend-path = directive', pattern: /(?:^|[\s{,])["']?backend-path["']?\s*=/im },
  { label: 'directory = directive', pattern: /(?:^|[\s{,])["']?directory["']?\s*=/im },
  { label: 'path = directive', pattern: /(?:^|[\s{,])["']?path["']?\s*=/im },
  { label: 'url = directive', pattern: /(?:^|[\s{,])["']?url["']?\s*=/im },
  { label: 'git = directive', pattern: /(?:^|[\s{,])["']?git["']?\s*=/im },
  { label: 'editable = directive', pattern: /(?:^|[\s{,])["']?editable["']?\s*=/im },
  { label: 'index-url = directive', pattern: /(?:^|[\s{,])["']?(?:extra-)?index-url["']?\s*=/im },
  { label: 'find-links = directive', pattern: /(?:^|[\s{,])["']?find-links["']?\s*=/im },
  { label: 'PEP 508 direct URL/path reference', pattern: /@\s*(?:(?:file|https?|git|ssh|ftp):|\/|[A-Za-z]:[\\/])/i },
  { label: 'Windows absolute drive path', pattern: /[A-Za-z]:[\\/]/ },
  { label: 'POSIX absolute path', pattern: /(?:["']\s*\/|=\s*\/)/ },
]

export function validateResearchUvProjectConfig(
  pyprojectToml: string,
  uvLock: string,
): void {
  const configs: readonly { readonly filename: string; readonly content: string }[] = [
    { filename: 'pyproject.toml', content: pyprojectToml },
    { filename: 'uv.lock', content: uvLock },
  ]
  for (const cfg of configs) {
    for (const rule of FORBIDDEN_UV_CONFIG_PATTERNS) {
      if (rule.pattern.test(cfg.content)) {
        throw new Error(
          `UNSAFE_UV_CONFIG: ${cfg.filename} contains disallowed directive (${rule.label})`,
        )
      }
    }
  }
}

function buildSanitizedPythonEnv(workDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    UV_NO_CONFIG: '1',
    UV_PROJECT_ENVIRONMENT: join(workDir, '.venv'),
    TMP: workDir,
    TEMP: workDir,
    TMPDIR: workDir,
  }
  for (const key of ALLOWED_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined && val.length > 0) {
      env[key] = val
    }
  }
  // Explicitly omit all ClinMesh database / secret / credential env vars
  delete env.CLINMESH_DATA_DIR
  delete env.CLINMESH_DATABASE_PATH
  delete env.DATABASE_URL
  delete env.OPENAI_API_KEY
  delete env.ANTHROPIC_API_KEY
  delete env.NCBI_API_KEY
  delete env.FIRECRAWL_API_KEY
  return env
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
      ['/T', '/F', '/PID', String(pid)],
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

function spawnCommandWithTimeout(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: Record<string, string>
    readonly timeoutMs: number
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let settled = false

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutHandle)
      if (error !== undefined) {
        rejectPromise(error)
        return
      }
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDIO_BYTES) return
      const remaining = MAX_STDIO_BYTES - stdoutBytes
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stdoutChunks.push(slice)
      stdoutBytes += slice.byteLength
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDIO_BYTES) return
      const remaining = MAX_STDIO_BYTES - stderrBytes
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stderrChunks.push(slice)
      stderrBytes += slice.byteLength
    })

    const timeoutHandle = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessTree(child)
    }, options.timeoutMs)
    timeoutHandle.unref()

    child.on('error', (error: Error) => {
      finish(new Error(`Python execution failed (${command}): ${error.message}`))
    })

    child.on('close', (code, signal) => {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (timedOut) {
        finish(
          new Error(
            `Python execution timed out after ${options.timeoutMs}ms (${command})${stderrText ? `: ${stderrText}` : ''}`,
          ),
        )
        return
      }
      if (code !== 0) {
        const detail = stderrText || (signal !== null ? `terminated by signal ${signal}` : `exit code ${code ?? 1}`)
        finish(new Error(`Python execution failed (${command}): ${detail}`))
        return
      }
      finish()
    })
  })
}

function isStrictlyInside(parentRealPath: string, childRealPath: string): boolean {
  const rel = relative(parentRealPath, childRealPath)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

async function readVerifiedOutputFile(
  workDir: string,
  outDir: string,
  outFile: string,
): Promise<string> {
  const realWorkDir = await realpath(workDir)

  const outDirStat = await lstat(outDir)
  if (outDirStat.isSymbolicLink() || !outDirStat.isDirectory()) {
    throw new Error('OUTPUT_PATH_ESCAPE: output directory must be a non-symlink directory')
  }
  const realOutDir = await realpath(outDir)
  if (!isStrictlyInside(realWorkDir, realOutDir)) {
    throw new Error('OUTPUT_PATH_ESCAPE: output directory resolved outside isolated workDir')
  }

  const outFileStat = await lstat(outFile)
  if (outFileStat.isSymbolicLink() || !outFileStat.isFile()) {
    throw new Error('OUTPUT_PATH_ESCAPE: output metrics file must be a regular non-symlink file')
  }
  if (outFileStat.size > MAX_OUTPUT_FILE_BYTES) {
    throw new Error(
      `OUTPUT_FILE_TOO_LARGE: output metrics file (${outFileStat.size} bytes) exceeds ${MAX_OUTPUT_FILE_BYTES} bytes`,
    )
  }

  const realOutFile = await realpath(outFile)
  if (!isStrictlyInside(realWorkDir, realOutFile) || !isStrictlyInside(realOutDir, realOutFile)) {
    throw new Error('OUTPUT_PATH_ESCAPE: output metrics file resolved outside isolated workDir')
  }

  return readFile(realOutFile, 'utf8')
}

async function prepareIsolatedPassDir(
  workDir: string,
  input: {
    readonly analysisScript: string
    readonly pyprojectToml: string
    readonly uvLock: string
    readonly datasetJson: string
    readonly datasetLockJson: string
  },
): Promise<{ readonly outDir: string; readonly outFile: string }> {
  const outDir = join(workDir, 'out')
  await mkdir(outDir, { recursive: true })
  await Promise.all([
    writeFile(join(workDir, 'pyproject.toml'), input.pyprojectToml, 'utf8'),
    writeFile(join(workDir, 'uv.lock'), input.uvLock, 'utf8'),
    writeFile(join(workDir, 'analysis.py'), input.analysisScript, 'utf8'),
    writeFile(join(workDir, 'dataset.lock.json'), input.datasetLockJson, 'utf8'),
    writeFile(join(workDir, 'dataset.json'), input.datasetJson, 'utf8'),
  ])
  return { outDir, outFile: join(outDir, 'metrics.json') }
}

export function computeMetricsReproducibilityHash(
  outputs: Pick<ExperimentOutputPayload, 'metrics' | 'subgroups'>,
): string {
  const canonical = canonicalJsonStringify(normalizeMetricsForReproducibilityHash(outputs))
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Executes a research `analysis.py` script twice in TWO completely separate temp
 * directories (`workDir1`, `workDir2`) on identical copies of the fixed snapshot
 * using `uv run --no-config --locked --offline` (`shell: false`, sanitized env,
 * symlink/realpath output containment, zero Operational SQLite access).
 */
export async function executeLockedResearchScriptTwice(input: {
  readonly analysisScript: string
  readonly pyprojectToml: string
  readonly uvLock: string
  readonly datasetRows: readonly Record<string, unknown>[]
  readonly datasetLock: readonly LockedDatasetEntry[]
  readonly timeoutMs?: number
}): Promise<LocalPythonExecutionResult> {
  validateResearchUvProjectConfig(input.pyprojectToml, input.uvLock)

  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 20_000, 2_000), 30_000)
  const datasetLockJson = `${JSON.stringify(input.datasetLock, null, 2)}\n`
  const datasetJson = `${JSON.stringify(input.datasetRows)}\n`

  let workDir1: string | undefined
  let workDir2: string | undefined

  try {
    workDir1 = await mkdtemp(join(tmpdir(), 'clinmesh-research-run1-'))
    workDir2 = await mkdtemp(join(tmpdir(), 'clinmesh-research-run2-'))

    const pass1Files = await prepareIsolatedPassDir(workDir1, {
      analysisScript: input.analysisScript,
      pyprojectToml: input.pyprojectToml,
      uvLock: input.uvLock,
      datasetJson,
      datasetLockJson,
    })
    const pass2Files = await prepareIsolatedPassDir(workDir2, {
      analysisScript: input.analysisScript,
      pyprojectToml: input.pyprojectToml,
      uvLock: input.uvLock,
      datasetJson,
      datasetLockJson,
    })

    const env1 = buildSanitizedPythonEnv(workDir1)
    const env2 = buildSanitizedPythonEnv(workDir2)

    const run1Args = [
      'run',
      '--no-config',
      '--locked',
      '--offline',
      '--project',
      workDir1,
      'python',
      '--',
      join(workDir1, 'analysis.py'),
      '--input',
      join(workDir1, 'dataset.json'),
      '--output',
      pass1Files.outFile,
    ]
    const run2Args = [
      'run',
      '--no-config',
      '--locked',
      '--offline',
      '--project',
      workDir2,
      'python',
      '--',
      join(workDir2, 'analysis.py'),
      '--input',
      join(workDir2, 'dataset.json'),
      '--output',
      pass2Files.outFile,
    ]

    const run1 = await spawnCommandWithTimeout('uv', run1Args, {
      cwd: workDir1,
      env: env1,
      timeoutMs,
    })
    const run2 = await spawnCommandWithTimeout('uv', run2Args, {
      cwd: workDir2,
      env: env2,
      timeoutMs,
    })

    const rawText1 = await readVerifiedOutputFile(workDir1, pass1Files.outDir, pass1Files.outFile)
    const rawText2 = await readVerifiedOutputFile(workDir2, pass2Files.outDir, pass2Files.outFile)

    const raw1: unknown = JSON.parse(rawText1)
    const raw2: unknown = JSON.parse(rawText2)

    const outputs1 = experimentOutputPayloadSchema.parse(raw1)
    const outputs2 = experimentOutputPayloadSchema.parse(raw2)

    const primaryMetricsHash = computeMetricsReproducibilityHash(outputs1)
    const rerunMetricsHash = computeMetricsReproducibilityHash(outputs2)

    return {
      outputs: {
        ...outputs1,
        primaryMetricsHash,
        rerunMetricsHash,
      },
      primaryMetricsHash,
      rerunMetricsHash,
      runnerCommand: 'uv run --no-config --locked --offline',
      stdout: run1.stdout,
      stderr: [run1.stderr, run2.stderr].filter(Boolean).join('\n'),
    }
  } finally {
    const cleanupTargets = [workDir1, workDir2].filter(
      (dir): dir is string => dir !== undefined,
    )
    await Promise.all(
      cleanupTargets.map(dir =>
        rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }).catch(() => undefined),
      ),
    )
  }
}
