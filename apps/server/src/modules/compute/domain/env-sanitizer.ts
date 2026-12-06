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
  'LC_ALL',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
] as const

const FORBIDDEN_COMPUTE_ENV_KEYS = new Set([
  'CLINMESH_DATABASE_PATH',
  'CLINMESH_AUTH_SECRET',
  'CLINMESH_CURSOR_SECRET',
  'CLINMESH_DEMO_PASSWORD',
  'BETTER_AUTH_SECRET',
  'DATABASE_URL',
  'SQLITE_PATH',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DASHSCOPE_API_KEY',
  'MINIMAX_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'HF_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
])

const FORBIDDEN_COMPUTE_ENV_PATTERN = /(SECRET|PASSWORD|PRIVATE_KEY|API_KEY|DATABASE_PATH|SQLITE|AUTH_TOKEN|ACCESS_KEY)/i

export function isForbiddenComputeEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  return FORBIDDEN_COMPUTE_ENV_KEYS.has(upper) || FORBIDDEN_COMPUTE_ENV_PATTERN.test(upper)
}

/**
 * Builds a strictly sanitized child environment for Compute subprocesses & containers.
 * Reuses the `@clinmesh/data-foundation/recipe-runner` envAllowlist model and additionally
 * guarantees Operational SQLite paths and server secrets can NEVER leak even if listed in envAllowlist.
 */
export function buildSanitizedComputeEnv(
  allowlist: readonly string[],
  sourceEnv: Readonly<Record<string, string | undefined>>,
  injectedComputeEnv: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {}

  for (const key of BASE_SYSTEM_ENV_KEYS) {
    const value = sourceEnv[key]
    if (value !== undefined && !isForbiddenComputeEnvKey(key)) {
      env[key] = value
    }
  }

  for (const key of allowlist) {
    if (isForbiddenComputeEnvKey(key)) continue
    const value = sourceEnv[key]
    if (value !== undefined) {
      env[key] = value
    }
  }

  for (const [key, value] of Object.entries(injectedComputeEnv)) {
    if (!isForbiddenComputeEnvKey(key)) {
      env[key] = value
    }
  }

  return env
}
