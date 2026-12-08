import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { LiveWorldInitError } from './kernel/index.ts'
import {
  initializeLiveWorld,
  type InitializeLiveWorldResult,
  type LiveInitDepartmentInput,
  type LiveInitWardInput,
} from './live-init.ts'
import type { BetterAuthPasswordHasher } from './modules/identity/index.ts'

const ALLOWED_OPTIONS = new Set([
  '--admin-email',
  '--admin-name',
  '--busy-timeout-ms',
  '--database',
  '--department',
  '--department-id',
  '--department-name',
  '--hospital-id',
  '--hospital-name',
  '--ward',
  '--workspace-id',
  '--workspace-name',
])

const REPEATABLE_OPTIONS = new Set([
  '--department',
  '--ward',
])

const FORBIDDEN_PASSWORD_FLAGS = new Set([
  '--admin-password',
  '--password',
  '-p',
])

const FORBIDDEN_PASSWORD_ENV_VARS = [
  'CLINMESH_ADMIN_PASSWORD',
  'CLINMESH_DEMO_PASSWORD',
  'CLINMESH_INITIAL_ADMIN_PASSWORD',
] as const

interface ParsedLiveInitCliOptions {
  readonly options: Map<string, string>
  readonly departments: LiveInitDepartmentInput[]
  readonly wards: LiveInitWardInput[]
}

function parseDepartmentSpec(raw: string): LiveInitDepartmentInput {
  const separatorIndex = raw.indexOf(':')
  if (separatorIndex <= 0 || separatorIndex === raw.length - 1) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      `--department 参数格式无效（需为 <id:name>）: ${raw}`,
    )
  }
  return {
    id: raw.slice(0, separatorIndex),
    name: raw.slice(separatorIndex + 1),
  }
}

function parseWardSpec(raw: string): LiveInitWardInput {
  const firstSeparator = raw.indexOf(':')
  const lastSeparator = raw.lastIndexOf(':')
  if (firstSeparator <= 0 || lastSeparator <= firstSeparator + 1 || lastSeparator === raw.length - 1) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      `--ward 参数格式无效（需为 <id:name:deptId>）: ${raw}`,
    )
  }
  return {
    id: raw.slice(0, firstSeparator),
    name: raw.slice(firstSeparator + 1, lastSeparator),
    departmentId: raw.slice(lastSeparator + 1),
  }
}

function parseCliOptions(arguments_: readonly string[]): ParsedLiveInitCliOptions {
  const options = new Map<string, string>()
  const departments: LiveInitDepartmentInput[] = []
  const wards: LiveInitWardInput[] = []
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]!
    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token
    if (FORBIDDEN_PASSWORD_FLAGS.has(flagName)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_PASSWORD_ARG_FORBIDDEN',
        `禁止通过命令行参数 ${flagName} 传递管理员密码，请通过交互式终端输入或标准输入（stdin）传入`,
      )
    }
    if (!ALLOWED_OPTIONS.has(token)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `不支持的参数: ${token}`,
      )
    }
    const value = arguments_[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `参数 ${token} 缺少取值`,
      )
    }
    if (REPEATABLE_OPTIONS.has(token)) {
      if (token === '--department') {
        departments.push(parseDepartmentSpec(value))
      } else {
        wards.push(parseWardSpec(value))
      }
      index += 1
      continue
    }
    if (options.has(token)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `参数 ${token} 重复指定`,
      )
    }
    options.set(token, value)
    index += 1
  }
  return { options, departments, wards }
}

async function readMutedTtyLine(prompt: string): Promise<string> {
  process.stderr.write(prompt)
  const stdin = process.stdin
  const wasRaw = Boolean(stdin.isRaw)
  stdin.resume()
  if (typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true)
  }
  return new Promise<string>((resolveLine, rejectLine) => {
    let buffer = ''
    const cleanup = (): void => {
      stdin.off('data', onData)
      stdin.off('error', onError)
      if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw)
      }
      stdin.pause()
    }
    const onError = (error: Error): void => {
      cleanup()
      rejectLine(error)
    }
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const char of text) {
        if (char === '\u0003') {
          cleanup()
          process.stderr.write('\n')
          rejectLine(new LiveWorldInitError('LIVE_INIT_PASSWORD_REQUIRED', '已取消密码输入'))
          return
        }
        if (char === '\r' || char === '\n') {
          cleanup()
          process.stderr.write('\n')
          resolveLine(buffer)
          return
        }
        if (char === '\u007f' || char === '\b') {
          buffer = buffer.slice(0, -1)
        } else {
          buffer += char
        }
      }
    }
    stdin.on('data', onData)
    stdin.on('error', onError)
  })
}

async function readPasswordFromProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const first = await readMutedTtyLine('请输入首位管理员密码（至少 12 位）: ')
    const confirm = await readMutedTtyLine('请再次输入管理员密码确认: ')
    if (first !== confirm) {
      throw new LiveWorldInitError('LIVE_INIT_INVALID_INPUT', '两次输入的管理员密码不一致')
    }
    return first
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? ''
  return firstLine
}

export interface RunLiveInitCliIo {
  readonly readPassword?: () => Promise<string>
  readonly passwordHasher?: BetterAuthPasswordHasher
  readonly now?: () => Date
}

/**
 * 真实世界初始化命令行入口逻辑。
 * 显式参数接收管理员邮箱与姓名；密码严禁通过 CLI 参数或环境变量传入，
 * 仅允许通过交互式终端隐显输入或标准输入（stdin）读取。
 */
export async function runLiveInitCli(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
  io: RunLiveInitCliIo = {},
): Promise<InitializeLiveWorldResult> {
  for (const envName of FORBIDDEN_PASSWORD_ENV_VARS) {
    if (Object.prototype.hasOwnProperty.call(environment, envName) && environment[envName] !== undefined) {
      throw new LiveWorldInitError(
        'LIVE_INIT_PASSWORD_ENV_FORBIDDEN',
        `真实世界初始化禁止通过环境变量 ${envName} 传入密码或演示口令`,
      )
    }
  }

  const { options, departments, wards } = parseCliOptions(arguments_)
  const databasePath = options.get('--database') ?? environment.CLINMESH_DATABASE_PATH
  if (databasePath === undefined || databasePath.trim().length === 0) {
    throw new LiveWorldInitError('LIVE_INIT_INVALID_INPUT', '必须通过 --database 或 CLINMESH_DATABASE_PATH 指定数据库路径')
  }
  const adminEmail = options.get('--admin-email')
  if (adminEmail === undefined || adminEmail.trim().length === 0) {
    throw new LiveWorldInitError('LIVE_INIT_INVALID_INPUT', '必须通过 --admin-email 显式指定首位管理员邮箱')
  }
  const adminDisplayName = options.get('--admin-name')
  if (adminDisplayName === undefined || adminDisplayName.trim().length === 0) {
    throw new LiveWorldInitError('LIVE_INIT_INVALID_INPUT', '必须通过 --admin-name 显式指定首位管理员姓名')
  }

  const busyTimeoutRaw = options.get('--busy-timeout-ms') ?? environment.CLINMESH_BUSY_TIMEOUT_MS
  let busyTimeoutMs: number | undefined
  if (busyTimeoutRaw !== undefined) {
    const parsedBusyTimeout = z.coerce.number().int().min(1).max(60_000).safeParse(busyTimeoutRaw)
    if (!parsedBusyTimeout.success) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `--busy-timeout-ms 取值无效（需为 1–60000 之间的整数）: ${busyTimeoutRaw}`,
      )
    }
    busyTimeoutMs = parsedBusyTimeout.data
  }

  const readPassword = io.readPassword ?? readPasswordFromProcessStdin
  const adminPassword = await readPassword()

  return initializeLiveWorld({
    databasePath: resolve(databasePath),
    adminEmail,
    adminDisplayName,
    adminPassword,
    ...(options.get('--workspace-id') === undefined ? {} : { workspaceId: options.get('--workspace-id')! }),
    ...(options.get('--workspace-name') === undefined ? {} : { workspaceName: options.get('--workspace-name')! }),
    ...(options.get('--hospital-id') === undefined ? {} : { hospitalOrganizationId: options.get('--hospital-id')! }),
    ...(options.get('--hospital-name') === undefined ? {} : { hospitalName: options.get('--hospital-name')! }),
    ...(options.get('--department-id') === undefined ? {} : { adminDepartmentId: options.get('--department-id')! }),
    ...(options.get('--department-name') === undefined ? {} : { adminDepartmentName: options.get('--department-name')! }),
    ...(departments.length === 0 ? {} : { departments }),
    ...(wards.length === 0 ? {} : { wards }),
    ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
    ...(io.now === undefined ? {} : { now: io.now }),
    ...(io.passwordHasher === undefined ? {} : { passwordHasher: io.passwordHasher }),
  })
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLiveInitCli(process.argv.slice(2), process.env).then((result) => {
    console.log(JSON.stringify(result, null, 2))
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
