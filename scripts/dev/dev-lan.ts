import { existsSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  SUPERVISED_RESTART_EXIT_CODE,
  runDevelopmentProcesses,
  type DevelopmentProcess,
} from './development-processes.ts'

function loadRepositoryEnvironment(repositoryRoot: string): void {
  const envFile = resolve(repositoryRoot, '.env')
  if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile)
  }
}

export function supportsAnsiColor(
  output: { isTTY: boolean },
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return output.isTTY && environment.NO_COLOR === undefined
}

export function renderHeading(text: string, color: boolean): string {
  return color ? `\x1b[1m${text}\x1b[0m` : text
}

export interface LanDevelopmentPlan {
  origins: string[]
  processes: DevelopmentProcess[]
  urls: string[]
}

function isPrivateIpv4(address: string): boolean {
  if (!isIPv4(address)) return false
  const [first, second] = address.split('.').map(Number)
  return first === 10
    || (first === 172 && second !== undefined && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 169 && second === 254)
}

export function findPrivateIpv4Addresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  return [...new Set(Object.values(interfaces)
    .flatMap(entries => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address))
    .map(entry => entry.address))]
    .sort()
}

export function resolveLanAddresses(
  explicitAddress: string | undefined,
  detectAddresses: () => string[] = findPrivateIpv4Addresses,
): string[] {
  if (explicitAddress === undefined) return detectAddresses()
  if (!isPrivateIpv4(explicitAddress)) {
    throw new Error('CLINMESH_LAN_IP must be a private IPv4 address')
  }
  return [explicitAddress]
}

export function createLanDevelopmentPlan(
  detectedAddresses: string[],
  environment: Readonly<Record<string, string | undefined>> = {},
): LanDevelopmentPlan {
  const addresses = [...new Set(detectedAddresses.filter(isPrivateIpv4))].sort()
  if (addresses.length === 0) {
    throw new Error('No private IPv4 address detected; set CLINMESH_LAN_IP explicitly')
  }

  const origins = [
    'http://127.0.0.1:51868',
    'http://127.0.0.1:51888',
    'http://localhost:51888',
    ...addresses.map(address => `http://${address}:51888`),
  ]

  return {
    origins,
    processes: [
      {
        args: ['--filter', '@clinmesh/server', 'dev:prepared'],
        environment: {
          ...resolveServerEnvironmentPaths(resolve(import.meta.dirname, '../..'), environment),
          CLINMESH_SUPERVISED_RESTART: '1',
          CLINMESH_TRUSTED_ORIGINS: origins.join(','),
        },
        name: 'Server',
        restartOnExitCodes: [SUPERVISED_RESTART_EXIT_CODE],
      },
      {
        args: ['dev:web', '--', '--host', '0.0.0.0'],
        environment: {},
        name: 'Web',
      },
    ],
    urls: addresses.map(address => `http://${address}:51888/`),
  }
}

export function resolveServerEnvironmentPaths(
  repositoryRoot: string,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const paths: Record<string, string> = {}
  for (const name of ['CLINMESH_DATABASE_PATH', 'CLINMESH_REFERENCE_DATABASE_PATH',
    'CLINMESH_GUIDELINE_DATABASE_PATH', 'CLINMESH_DRG_RULES_DIRECTORY',
    'CLINMESH_DRG_RULES_REVIEW_PATH', 'CLINMESH_WEB_ROOT'] as const) {
    const value = environment[name]
    if (value !== undefined) paths[name] = isAbsolute(value) ? value : resolve(repositoryRoot, value)
  }
  return paths
}

export async function runLanDevelopment(): Promise<number> {
  loadRepositoryEnvironment(resolve(import.meta.dirname, '../..'))
  const color = supportsAnsiColor(process.stdout, process.env)
  console.info(renderHeading('ClinMesh 局域网开发环境', color))
  console.info('')
  const plan = createLanDevelopmentPlan(
    resolveLanAddresses(process.env.CLINMESH_LAN_IP),
    process.env,
  )
  console.info('')
  console.info(renderHeading('访问地址', color))
  for (const url of plan.urls) console.info(`  局域网  ${url}`)
  console.info('  本机    http://127.0.0.1:51888/')
  console.info('')
  return await runDevelopmentProcesses(plan)
}

const entryPath = process.argv[1]
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runLanDevelopment()
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    })
}
