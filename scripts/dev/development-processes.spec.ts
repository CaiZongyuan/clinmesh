import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

function runHarness(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: process.cwd() }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

it.each(['startup', 'SIGINT', 'SIGTERM', 'failure'] as const)('cleans both process trees on %s, including orphaned descendants', async mode => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh process 中文 '))
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const pids: number[] = []
  try {
    const fixture = join(directory, 'child.cjs')
    await writeFile(fixture, `
const { spawn } = require('node:child_process')
const { writeFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const [directory, role, mode] = process.argv.slice(2)
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' })
writeFileSync(join(directory, role + '.pid'), String(grandchild.pid))
console.log('starting-' + role)
setTimeout(() => console.log('ready-' + role), 200)
if (mode === 'failure' && role === 'first') {
  setInterval(() => { if (existsSync(join(directory, 'second.pid'))) process.exit(7) }, 20)
} else setInterval(() => {}, 1000)
`)
    const harness = join(directory, 'harness.mts')
    const command = process.platform === 'win32' ? join(directory, 'launcher.cmd') : process.execPath
    if (process.platform === 'win32') await writeFile(command, `@echo off\r\n"${process.execPath}" %*\r\n`)
    await writeFile(harness, `
import { runDevelopmentProcesses } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'development-processes.ts')).href)}
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const ready = new Set()
const code = await runDevelopmentProcesses({ processes: ['first', 'second'].map(role => ({
  name: role, command: ${JSON.stringify(command)}, args: [${JSON.stringify(fixture)}, ${JSON.stringify(directory)}, role, ${JSON.stringify(mode)}], environment: {},
  output: { prefix: role, onText(text) {
    if (${JSON.stringify(mode)} === 'startup' && text.includes('starting-')) process.emit('SIGINT')
    if (text.includes('ready-' + role)) ready.add(role)
    if (ready.size === 2 && ['SIGINT', 'SIGTERM'].includes(${JSON.stringify(mode)})) process.emit(${JSON.stringify(mode)})
  } }
})) })
console.log('exit-code=' + code)
const readPid = role => {
  const path = join(${JSON.stringify(directory)}, role + '.pid')
  if (!existsSync(path)) return 0
  return Number(readFileSync(path, 'utf8'))
}
const alive = pid => {
  // Number.isInteger 同时拒绝缺失文件的 0 和损坏内容的 NaN（NaN 会被强转为 pid 0，探测到 harness 自身进程组）
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    // 只把 ESRCH 视为已死；EPERM 等其余错误如实抛出，避免把仍存活的进程误判为已清理
    if (error.code === 'ESRCH') return false
    throw error
  }
}
// 刚被杀掉的孤儿进程在内核收尸前仍能被 kill(pid, 0) 探测为存活，轮询等待回收完成后再判定
const collectSurvivors = () => ['first', 'second'].filter(role => alive(readPid(role)))
const deadline = Date.now() + 3000
let survivors = collectSurvivors()
while (survivors.length > 0 && Date.now() < deadline) {
  await new Promise(resolve => setTimeout(resolve, 50))
  survivors = collectSurvivors()
}
console.log('survivors=' + survivors.join(','))
process.exitCode = 0
`)
    const output = await runHarness(['--import', 'tsx', harness])
    for (const role of ['first', 'second']) {
      const pid = Number(await readFile(join(directory, `${role}.pid`), 'utf8').catch(() => '0'))
      if (pid > 0) pids.push(pid)
    }
    expect(pids.length).toBeGreaterThanOrEqual(mode === 'startup' ? 1 : 2)
    if (mode === 'startup') expect(output).not.toContain('ready-')
    expect(output).toContain(`exit-code=${mode === 'failure' ? 7 : 0}`)
    expect(output).toMatch(/survivors=\r?\n/)
    await expect.poll(() => pids.every(pid => !alive(pid)), { timeout: 3000 }).toBe(true)
    expect(alive(unrelated.pid!)).toBe(true)
  } finally {
    unrelated.kill()
    for (const role of ['first', 'second']) {
      const pid = Number(await readFile(join(directory, `${role}.pid`), 'utf8').catch(() => '0'))
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL')
    }
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)

it('respawns only the supervised process on exit code 75 without tearing down siblings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-supervised-restart-'))
  const pidsToCleanup: number[] = []
  try {
    const fixture = join(directory, 'supervised-child.cjs')
    await writeFile(fixture, `
const { spawn } = require('node:child_process')
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const [directory, role] = process.argv.slice(2)
const countPath = join(directory, role + '.count')
const runNumber = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) + 1 : 1
writeFileSync(countPath, String(runNumber))
appendFileSync(join(directory, role + '.runs.log'), runNumber + ':' + process.pid + '\\n')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' })
appendFileSync(join(directory, 'grandchildren.pid'), grandchild.pid + '\\n')
console.log('started-' + role + '-run-' + runNumber)
if (role === 'server' && runNumber === 1) {
  setInterval(() => {
    if (existsSync(join(directory, 'web.count'))) {
      process.exit(75)
    }
  }, 20)
} else {
  setInterval(() => {}, 1000)
}
`)
    const harness = join(directory, 'supervised-harness.mts')
    const command = process.platform === 'win32' ? join(directory, 'launcher.cmd') : process.execPath
    if (process.platform === 'win32') await writeFile(command, `@echo off\r\n"${process.execPath}" %*\r\n`)
    await writeFile(harness, `
import { runDevelopmentProcesses, SUPERVISED_RESTART_EXIT_CODE } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'development-processes.ts')).href)}
let serverRestarted = false
let webStarted = false
let signalled = false
const maybeStop = () => {
  if (serverRestarted && webStarted && !signalled) {
    signalled = true
    process.emit('SIGINT')
  }
}
const code = await runDevelopmentProcesses({
  processes: [
    {
      name: 'server',
      command: ${JSON.stringify(command)},
      args: [${JSON.stringify(fixture)}, ${JSON.stringify(directory)}, 'server'],
      environment: {},
      restartOnExitCodes: [SUPERVISED_RESTART_EXIT_CODE],
      output: {
        prefix: 'server',
        onText(text) {
          if (text.includes('started-server-run-2')) {
            serverRestarted = true
            maybeStop()
          }
        },
      },
    },
    {
      name: 'web',
      command: ${JSON.stringify(command)},
      args: [${JSON.stringify(fixture)}, ${JSON.stringify(directory)}, 'web'],
      environment: {},
      output: {
        prefix: 'web',
        onText(text) {
          if (text.includes('started-web-run-1')) {
            webStarted = true
            maybeStop()
          }
        },
      },
    },
  ],
})
console.log('exit-code=' + code)
process.exitCode = 0
`)
    const output = await runHarness(['--import', 'tsx', harness])
    expect(output).toContain('started-server-run-1')
    expect(output).toContain('started-server-run-2')
    expect(output).toContain('started-web-run-1')
    expect(output).toContain('exit-code=0')

    const serverRuns = (await readFile(join(directory, 'server.runs.log'), 'utf8')).trim().split(/\r?\n/)
    const webRuns = (await readFile(join(directory, 'web.runs.log'), 'utf8')).trim().split(/\r?\n/)
    expect(serverRuns).toHaveLength(2)
    expect(webRuns).toHaveLength(1)

    const grandchildPids = (await readFile(join(directory, 'grandchildren.pid'), 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map(Number)
      .filter(pid => Number.isInteger(pid) && pid > 0)
    pidsToCleanup.push(...grandchildPids)
    expect(grandchildPids.length).toBeGreaterThanOrEqual(3)
    await expect.poll(() => grandchildPids.every(pid => !alive(pid)), { timeout: 3000 }).toBe(true)
  } finally {
    for (const pid of pidsToCleanup) {
      if (alive(pid)) process.kill(pid, 'SIGKILL')
    }
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)
