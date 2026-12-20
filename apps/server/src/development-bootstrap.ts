import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import { isIpv4InCidr, isRfc1918OrUlaPrivateIp, parseIpv4ToUint32, parseIpv6ToBigInt } from './kernel/ip-address-guard.ts'

export const developmentDatabasePath = '.data/clinmesh.sqlite'

const generatedSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const bootstrapSchema = z.strictObject({
  CLINMESH_AUTH_SECRET: generatedSecret,
  CLINMESH_CURSOR_SECRET: generatedSecret,
  CLINMESH_CREDENTIAL_MASTER_KEY: generatedSecret,
  CLINMESH_DATABASE_PATH: z.literal(developmentDatabasePath),
  CLINMESH_DEMO_PASSWORD: generatedSecret,
})

export function isLocalDevelopmentListener(host: string): boolean {
  if (host.includes('%')) return false
  if (host.toLowerCase() === 'localhost') return true
  const family = isIP(host)
  if (family === 0) return false
  if (isRfc1918OrUlaPrivateIp(host)) return true
  if (family === 6) {
    return parseIpv6ToBigInt(host) === 1n
  }
  const ipv4 = parseIpv4ToUint32(host)
  return ipv4 !== null && (isIpv4InCidr(ipv4, '127.0.0.0', 8) || isIpv4InCidr(ipv4, '169.254.0.0', 16))
}

function assertWindowsFileAccess(file: string, configure: boolean): void {
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:CLINMESH_BOOTSTRAP_FILE
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $path
    if ($env:CLINMESH_BOOTSTRAP_ACL -eq 'configure') {
      $acl.SetAccessRuleProtection($true, $false)
      $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
      Set-Acl -LiteralPath $path -AclObject $acl
    } else {
      $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
      if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $user) { exit 1 }
    }
  `
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, CLINMESH_BOOTSTRAP_FILE: file, CLINMESH_BOOTSTRAP_ACL: configure ? 'configure' : 'verify' },
    stdio: 'ignore',
    windowsHide: true,
  })
}

function readBootstrapFile(path: string): z.infer<typeof bootstrapSchema> {
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || (process.getuid !== undefined
      && ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()))) {
      throw new Error(`开发配置文件须由当前用户独占读写：${path}`)
    }
    if (process.platform === 'win32') assertWindowsFileAccess(path, false)
    const parsed = bootstrapSchema.safeParse(parseEnv(readFileSync(file, 'utf8')))
    if (!parsed.success) throw new Error(`开发配置文件格式无效：${path}`)
    return parsed.data
  } finally {
    closeSync(file)
  }
}

export function loadDevelopmentBootstrap(path: string): z.infer<typeof bootstrapSchema> {
  try {
    return readBootstrapFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(directory, '.development-'))
  const stagedFile = join(staging, 'development.env')
  try {
    const randomSecret = () => randomBytes(32).toString('base64url')
    const values = {
      CLINMESH_AUTH_SECRET: randomSecret(),
      CLINMESH_CURSOR_SECRET: randomSecret(),
      CLINMESH_CREDENTIAL_MASTER_KEY: randomSecret(),
      CLINMESH_DATABASE_PATH: developmentDatabasePath,
      CLINMESH_DEMO_PASSWORD: randomSecret(),
    }
    writeFileSync(stagedFile, '', { flag: 'wx', mode: 0o600 })
    if (process.platform === 'win32') assertWindowsFileAccess(stagedFile, true)
    writeFileSync(stagedFile, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''))
    // Install the complete file without replacing a concurrent startup's credentials.
    try {
      linkSync(stagedFile, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return readBootstrapFile(path)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
