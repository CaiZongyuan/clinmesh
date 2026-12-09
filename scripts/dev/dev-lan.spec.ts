import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import {
  createLanDevelopmentPlan,
  findPrivateIpv4Addresses,
  renderHeading,
  resolveLanAddresses,
  supportsAnsiColor,
} from './dev-lan.ts'

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 500
  while (Date.now() < deadline) {
    try {
      readFileSync(path)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await delay(10)
  }
  throw new Error(`File ${path} was not created`)
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 500
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) return
    await delay(10)
  }
  throw new Error(`Process ${pid} did not exit`)
}

function networkAddress(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    cidr: `${address}/24`,
    family: 'IPv4',
    internal,
    mac: '00:00:00:00:00:00',
    netmask: '255.255.255.0',
  }
}

describe('findPrivateIpv4Addresses', () => {
  it('returns private LAN addresses without loopback or public interfaces', () => {
    expect(findPrivateIpv4Addresses({
      docker0: [networkAddress('172.17.0.1')],
      ethernet: [networkAddress('192.168.1.23'), networkAddress('203.0.113.8')],
      loopback: [networkAddress('127.0.0.1', true)],
      wifi: [networkAddress('10.0.0.7')],
    })).toEqual(['10.0.0.7', '172.17.0.1', '192.168.1.23'])
  })
})

describe('createLanDevelopmentPlan', () => {
  it('creates one Server and Web process with trusted LAN origins', () => {
    expect(createLanDevelopmentPlan(['192.168.1.23'])).toEqual({
      origins: [
        'http://127.0.0.1:51868',
        'http://127.0.0.1:51888',
        'http://localhost:51888',
        'http://192.168.1.23:51888',
      ],
      processes: [
        {
          args: ['--filter', '@clinmesh/server', 'dev:prepared'],
          environment: {
            CLINMESH_SUPERVISED_RESTART: '1',
            CLINMESH_TRUSTED_ORIGINS: 'http://127.0.0.1:51868,http://127.0.0.1:51888,http://localhost:51888,http://192.168.1.23:51888',
          },
          name: 'Server',
          restartOnExitCodes: [75],
        },
        {
          args: ['dev:web', '--', '--host', '0.0.0.0'],
          environment: {},
          name: 'Web',
        },
      ],
      urls: ['http://192.168.1.23:51888/'],
    })
  })

  it('requires a private IPv4 address', () => {
    expect(() => createLanDevelopmentPlan([])).toThrow('CLINMESH_LAN_IP')
  })

  it('trusts the localhost URL advertised by Vite', () => {
    expect(createLanDevelopmentPlan(['192.168.1.23']).origins).toContain(
      'http://localhost:51888',
    )
  })

  it('starts Server against the same absolute data paths prepared from the repository root', () => {
    const repositoryRoot = resolve(import.meta.dirname, '../..')
    const plan = createLanDevelopmentPlan(['192.168.1.23'], {
      CLINMESH_DATABASE_PATH: '.data/clinmesh.sqlite',
      CLINMESH_REFERENCE_DATABASE_PATH: '.data/clinmesh-reference.sqlite',
      CLINMESH_GUIDELINE_DATABASE_PATH: '.data/clinmesh-guidelines.sqlite',
      CLINMESH_DRG_RULES_DIRECTORY: '.data/drg-rules/reviewed-v2',
      CLINMESH_DRG_RULES_REVIEW_PATH: '.data/drg-rules/reviews/reviewed-v2.json',
      CLINMESH_WEB_ROOT: 'apps/web/dist',
    })

    expect(plan.processes[0]?.environment).toMatchObject({
      CLINMESH_DATABASE_PATH: join(repositoryRoot, '.data/clinmesh.sqlite'),
      CLINMESH_REFERENCE_DATABASE_PATH: join(repositoryRoot, '.data/clinmesh-reference.sqlite'),
      CLINMESH_GUIDELINE_DATABASE_PATH: join(repositoryRoot, '.data/clinmesh-guidelines.sqlite'),
      CLINMESH_DRG_RULES_DIRECTORY: join(repositoryRoot, '.data/drg-rules/reviewed-v2'),
      CLINMESH_DRG_RULES_REVIEW_PATH: join(repositoryRoot, '.data/drg-rules/reviews/reviewed-v2.json'),
      CLINMESH_WEB_ROOT: join(repositoryRoot, 'apps/web/dist'),
    })
  })
})

describe('resolveLanAddresses', () => {
  it('skips interface detection when an explicit address is provided', () => {
    const detectAddresses = vi.fn(() => {
      throw new Error('interface detection failed')
    })

    expect(resolveLanAddresses('192.168.50.4', detectAddresses)).toEqual(['192.168.50.4'])
    expect(detectAddresses).not.toHaveBeenCalled()
  })

  it('rejects an explicit public address', () => {
    expect(() => resolveLanAddresses('203.0.113.8')).toThrow('private IPv4')
  })
})

describe('supportsAnsiColor', () => {
  it('enables color only for an interactive terminal without NO_COLOR', () => {
    expect(supportsAnsiColor({ isTTY: true }, {})).toBe(true)
    expect(supportsAnsiColor({ isTTY: true }, { NO_COLOR: '1' })).toBe(false)
    expect(supportsAnsiColor({ isTTY: false }, {})).toBe(false)
    expect(supportsAnsiColor({ isTTY: false }, { NO_COLOR: '1' })).toBe(false)
  })
})

describe('renderHeading', () => {
  it('boldens headings only when color output is enabled', () => {
    expect(renderHeading('数据源', true)).toBe('\x1b[1m数据源\x1b[0m')
    expect(renderHeading('数据源', false)).toBe('数据源')
  })
})

describe.skipIf(process.platform === 'win32')('pnpm dev:lan process supervision', () => {
  it('stops both development process trees after SIGINT', async () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), 'clinmesh-dev-lan-'))
    const fakePackageManagerPath = join(temporaryDirectory, 'pnpm')
    const pidPathPrefix = join(temporaryDirectory, 'grandchild')
    const serverGrandchildPidPath = `${pidPathPrefix}.dev-server.pid`
    const webGrandchildPidPath = `${pidPathPrefix}.dev-web.pid`
    const referenceDatabasePath = join(temporaryDirectory, 'reference.sqlite')
    const repositoryRoot = resolve(import.meta.dirname, '../..')
    const grandchildPids: number[] = []
    let command: ReturnType<typeof spawn> | undefined

    writeFileSync(fakePackageManagerPath, `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')

const role = process.argv.includes('dev:prepared') ? 'dev:server' : process.argv[2]
const pidPathPrefix = process.env.CLINMESH_TEST_GRANDCHILD_PID_PREFIX
if (pidPathPrefix === undefined) process.exit(2)

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
})
writeFileSync(pidPathPrefix + '.' + role.replace(':', '-') + '.pid', String(grandchild.pid))
setInterval(() => {}, 1000)
`)
    chmodSync(fakePackageManagerPath, 0o755)
    writeFileSync(referenceDatabasePath, '')

    try {
      command = spawn(resolve(repositoryRoot, 'node_modules/.bin/tsx'), ['scripts/dev/dev-lan.ts'], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          CLINMESH_LAN_IP: '192.168.50.4',
          CLINMESH_REFERENCE_DATABASE_PATH: referenceDatabasePath,
          CLINMESH_TEST_GRANDCHILD_PID_PREFIX: pidPathPrefix,
          PATH: `${temporaryDirectory}:${process.env.PATH ?? ''}`,
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      })

      const startedCommand = command
      await new Promise<void>((resolveReady, rejectReady) => {
        let output = ''
        startedCommand.stdout!.on('data', chunk => {
          output += String(chunk)
          if (output.includes('访问地址')) resolveReady()
        })
        startedCommand.once('error', rejectReady)
        startedCommand.once('exit', () => rejectReady(new Error('Launcher exited before starting development processes')))
      })
      await Promise.all([
        waitForFile(serverGrandchildPidPath),
        waitForFile(webGrandchildPidPath),
      ])
      grandchildPids.push(
        Number(readFileSync(serverGrandchildPidPath, 'utf8')),
        Number(readFileSync(webGrandchildPidPath, 'utf8')),
      )

      startedCommand.kill('SIGINT')
      const exitCode = await new Promise<number | null>((resolveExitCode, reject) => {
        startedCommand.once('error', reject)
        startedCommand.once('close', resolveExitCode)
      })

      expect(exitCode).toBe(0)
      await Promise.all(grandchildPids.map(waitForProcessExit))
    } finally {
      if (command?.exitCode === null) command.kill('SIGINT')
      for (const pid of grandchildPids) {
        if (isProcessRunning(pid)) process.kill(pid, 'SIGKILL')
      }
      rmSync(temporaryDirectory, { force: true, recursive: true })
    }
  })
})
