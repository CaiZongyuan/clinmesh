import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readServerEnvironment } from './config.ts'
import { isInMemorySqlitePath } from './infrastructure/sqlite/database.ts'
import {
  CredentialStoreError,
  DEFAULT_SERVER_CREDENTIALS_FILENAME,
  ServerCredentialStore,
  type CredentialReencryptResult,
} from './kernel/credential-store.ts'

export interface CredentialsCliResult {
  readonly ok: boolean
  readonly exitCode: number
  readonly payload:
    | ({ readonly ok: true } & CredentialReencryptResult)
    | { readonly ok: false; readonly code: string; readonly message: string }
}

function parseFlagValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === flag) {
      return argv[i + 1]
    }
    if (token?.startsWith(`${flag}=`)) {
      return token.slice(flag.length + 1)
    }
  }
  return undefined
}

export function runCredentialsCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): CredentialsCliResult {
  const command = argv[0]
  if (command !== 'reencrypt') {
    return {
      ok: false,
      exitCode: 2,
      payload: {
        ok: false,
        code: 'INVALID_COMMAND',
        message: 'Usage: credentials-cli reencrypt [--file <path>]',
      },
    }
  }

  const fileFlag = parseFlagValue(argv.slice(1), '--file')
  const databasePath = env.CLINMESH_DATABASE_PATH?.trim()
  const fallbackFromDatabaseDir = databasePath !== undefined && databasePath.length > 0 && !isInMemorySqlitePath(databasePath)
    ? join(dirname(resolve(cwd, databasePath)), DEFAULT_SERVER_CREDENTIALS_FILENAME)
    : undefined
  const filePath = resolve(
    cwd,
    fileFlag ?? env.CLINMESH_CREDENTIALS_PATH ?? fallbackFromDatabaseDir ?? `.data/${DEFAULT_SERVER_CREDENTIALS_FILENAME}`,
  )
  const masterKey = env.CLINMESH_CREDENTIAL_MASTER_KEY?.trim()
  const previousKey = env.CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS?.trim()

  try {
    const store = new ServerCredentialStore({
      worldMode: 'live',
      filePath,
      ...(masterKey !== undefined && masterKey.length > 0 ? { masterKey } : {}),
      ...(previousKey !== undefined && previousKey.length > 0 ? { previousMasterKeys: [previousKey] } : {}),
      autoBootstrapSandboxKey: false,
    })
    const result = store.reencrypt()
    return {
      ok: true,
      exitCode: 0,
      payload: {
        ok: true,
        ...result,
      },
    }
  } catch (error) {
    if (error instanceof CredentialStoreError) {
      return {
        ok: false,
        exitCode: 1,
        payload: {
          ok: false,
          code: error.code,
          message: error.message,
        },
      }
    }
    return {
      ok: false,
      exitCode: 1,
      payload: {
        ok: false,
        code: 'CREDENTIAL_REENCRYPT_FAILED',
        message: error instanceof Error ? error.message : 'Credential re-encryption failed',
      },
    }
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  const env = readServerEnvironment(process.env)
  const result = runCredentialsCli(process.argv.slice(2), env)
  process.stdout.write(`${JSON.stringify(result.payload)}\n`)
  process.exitCode = result.exitCode
}
