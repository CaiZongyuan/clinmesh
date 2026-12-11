import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { openClinMeshDatabase, canonicalStateHash, registrationTakeoverProtectedHash, registrationRestoreProtectedHash } from '../src/infrastructure/sqlite/database.ts'
import { backupSetManifestSchema } from '../src/infrastructure/sqlite/database-set.ts'
import { allocateRegistrationNumber, readRegistrationNumberState, registrationCountersHash } from '../src/infrastructure/sqlite/registration-numbering.ts'
import { prepareLiveSessionStore } from '../src/infrastructure/sqlite/session-store.ts'
import { runDatabaseCli } from '../src/database-cli.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createWorkerTemplateCache, FAST_TEST_PASSWORD_HASHER, finalizeSqliteTemplate } from './fixtures/test-runtime.ts'

const faults = vi.hoisted(() => ({ destination: '' }))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, linkSync: (...args: Parameters<typeof actual.linkSync>) => {
    if (String(args[1]) === faults.destination) throw new Error('synthetic publication failure')
    return actual.linkSync(...args)
  } }
})

const directories: string[] = []
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); faults.destination = ''
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const liveTemplate = createWorkerTemplateCache('clinmesh-takeover-template-', async directory => {
  const databasePath = join(directory, 'source.sqlite')
  await initializeLiveWorld({ databasePath, adminEmail: 'admin@takeover.example', adminDisplayName: '合成管理员',
    adminPassword: 'Synthetic-Password-832!', passwordHasher: FAST_TEST_PASSWORD_HASHER })
  await runDatabaseCli(['session-split', '--database', databasePath, '--confirm', 'writers-stopped'], {})
  const backupPath = join(directory, 'backup-set')
  await runDatabaseCli(['backup', '--database', databasePath, '--output', backupPath], {})
  finalizeSqliteTemplate(databasePath)
  finalizeSqliteTemplate(`${databasePath}.sessions.sqlite`)
  return { databasePath, backupPath }
})

async function fixture(beforeBackup?: (database: ReturnType<typeof openClinMeshDatabase>) => void) {
  const template = await liveTemplate()
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-832-'))
  directories.push(directory)
  const databasePath = join(directory, 'source.sqlite')
  for (const suffix of ['', '.sessions.sqlite', '.session-store.json']) {
    copyFileSync(`${template.databasePath}${suffix}`, `${databasePath}${suffix}`)
  }
  if (beforeBackup !== undefined) {
    const database = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
    try { beforeBackup(database) } finally { database.close() }
  }
  const backupPath = join(directory, 'backup-set')
  if (beforeBackup === undefined) cpSync(template.backupPath, backupPath, { recursive: true })
  else await runDatabaseCli(['backup', '--database', databasePath, '--output', backupPath], {})
  const destinationPath = join(directory, 'restored.sqlite')
  const restore = ['restore', '--authority-database', join(directory, 'lost.sqlite'), '--backup', backupPath, '--destination', destinationPath]
  return { directory, databasePath, backupPath, destinationPath, restore }
}

it('原权威不可达时真实 CLI 要求显式接管，且隔离声明、理由、执行者均必填', async () => {
  const source = await fixture()
  await expect(runDatabaseCli(source.restore, {})).rejects.toThrow('RESTORE_AUTHORITY_TAKEOVER_REQUIRED')
  await expect(runDatabaseCli([...source.restore, '--takeover', 'disaster-recovery'], {})).rejects.toThrow('RESTORE_ISOLATION_CONFIRMATION_REQUIRED')
  const confirmed = [...source.restore, '--takeover', 'disaster-recovery', '--isolation-confirmation', '运维甲；工单 SYN-832；旧节点断电封存，已排查其他实例，唯一接管']
  await expect(runDatabaseCli(confirmed, {})).rejects.toThrow('reason')
  await expect(runDatabaseCli([...confirmed, '--reason', '合成主机损毁演练'], {})).rejects.toThrow('executedBy')
  expect(existsSync(source.destinationPath)).toBe(false)
})

function takeover(restore: string[]) {
  return [...restore, '--takeover', 'disaster-recovery', '--reason', '合成主机损毁演练', '--executed-by', '运维甲',
    '--isolation-confirmation', '运维乙 / SYN-832；旧节点断电断网、磁盘封存、其他恢复实例已停、唯一接管实例已确认']
}

it('完整 live 备份经 CLI 接管后使用完整代次，来源保真且双库可启动，灾后常规恢复与再次接管延续各自代次', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
  const issue = (database: ReturnType<typeof openClinMeshDatabase>, date = '2026-12-10') =>
    database.driver.transaction(() => allocateRegistrationNumber(database, date)).immediate()
  const source = await fixture(database => {
    database.driver.transaction(() => {
      for (let index = 0; index < 100; index += 1) allocateRegistrationNumber(database, '2026-12-10')
      allocateRegistrationNumber(database, '2026-12-15')
    }).immediate()
  })
  const old = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  const priorNumbers: string[] = []
  try {
    old.driver.transaction(() => {
      for (let index = 0; index < 1400; index += 1) priorNumbers.push(allocateRegistrationNumber(old, '2026-12-10'))
    }).immediate()
  } finally { old.close() }
  const sourceBytes = readFileSync(source.databasePath)
  const report = await runDatabaseCli(takeover(source.restore), {})
  expect(report).toMatchObject({ integrity: 'ok', takeover: { previousAuthorityId: expect.any(String), recoveryGeneration: expect.stringMatching(/^[0-9a-f-]{36}$/),
    rangeStartDate: '2026-12-10', rangeEndDate: '2026-12-12' }, sourceStateHash: expect.any(String), protectedStateHash: expect.any(String),
    sessions: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } })
  const candidate = openClinMeshDatabase({ databasePath: source.destinationPath, busyTimeoutMs: 5000 })
  let generation: string
  try {
    const state = readRegistrationNumberState(candidate)
    generation = state.authorityId
    expect(state).toMatchObject({ recoveryGeneration: generation, counters: [
      { visitDate: '2026-12-10', highWater: 100 }, { visitDate: '2026-12-11', highWater: 0 },
      { visitDate: '2026-12-12', highWater: 0 }, { visitDate: '2026-12-15', highWater: 1 },
    ] })
    expect(report).toMatchObject({ canonicalStateHash: canonicalStateHash(candidate) })
    const number = issue(candidate)
    expect(number).toBe(`CM-OP-R${generation}-20261210-000101`)
    expect(priorNumbers).not.toContain(number)
    expect(issue(candidate, '2026-12-15')).toBe(`CM-OP-R${generation}-20261215-000002`)
    await prepareLiveSessionStore(candidate, `${source.destinationPath}.sessions.sqlite`)
  } finally { candidate.close() }
  expect(readFileSync(source.databasePath).equals(sourceBytes)).toBe(true)
  const reopened = openClinMeshDatabase({ databasePath: source.destinationPath, busyTimeoutMs: 5000 })
  try { expect(issue(reopened, '2026-12-13')).toBe(`CM-OP-R${generation}-20261213-000001`) } finally { reopened.close() }
  const postBackup = join(source.directory, 'post-set')
  await runDatabaseCli(['backup', '--database', source.destinationPath, '--output', postBackup], {})
  const routine = join(source.directory, 'routine.sqlite')
  await runDatabaseCli(['restore', '--authority-database', source.destinationPath, '--backup', postBackup, '--destination', routine], {})
  const restored = openClinMeshDatabase({ databasePath: routine, busyTimeoutMs: 5000 })
  try { expect(issue(restored)).toBe(`CM-OP-R${generation}-20261210-000102`) } finally { restored.close() }
  const next = join(source.directory, 'second.sqlite')
  await runDatabaseCli(takeover(['restore', '--authority-database', join(source.directory, 'lost-again.sqlite'), '--backup', postBackup, '--destination', next]), {})
  const second = openClinMeshDatabase({ databasePath: next, busyTimeoutMs: 5000 })
  try {
    expect(readRegistrationNumberState(second).authorityId).not.toBe(generation)
    expect(issue(second)).not.toBe(`CM-OP-R${generation}-20261210-000102`)
    await prepareLiveSessionStore(second, `${next}.sessions.sqlite`)
  } finally { second.close() }
})

it.each(['active', 'retired', 'corrupt', 'foreign', 'not-sqlite'])('接管不能把可达的 %s 权威伪装为失联', async kind => {
  const source = await fixture()
  if (kind === 'not-sqlite') writeFileSync(source.databasePath, 'synthetic invalid sqlite')
  else {
    const database = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
    try {
      if (kind === 'retired') database.driver.exec("UPDATE registration_number_authority SET status='retired'")
      if (kind === 'corrupt') database.driver.exec("UPDATE registration_number_authority SET counters_hash=printf('%064d',0)")
      if (kind === 'foreign') database.driver.exec("UPDATE registration_number_authority SET authority_id='00000000-0000-4000-8000-000000000001'")
    } finally { database.close() }
  }
  const restore = [...source.restore]
  restore[2] = source.databasePath
  const before = readFileSync(source.databasePath)
  await expect(runDatabaseCli(takeover(restore), {})).rejects.toThrow()
  expect(readFileSync(source.databasePath).equals(before)).toBe(true)
  expect(existsSync(source.destinationPath)).toBe(false)
})

it('空计数从接管日开始，灾后安全整数边界不回绕，损坏代次或日志不能回退普通号码', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
  const source = await fixture()
  await runDatabaseCli(takeover(source.restore), {})
  const database = openClinMeshDatabase({ databasePath: source.destinationPath, busyTimeoutMs: 5000 })
  try {
    const state = readRegistrationNumberState(database)
    expect(state.counters).toEqual([{ visitDate: '2026-12-12', highWater: 0 }])
    const issue = () => database.driver.transaction(() => allocateRegistrationNumber(database, '2026-12-12')).immediate()
    expect(issue()).toBe(`CM-OP-R${state.authorityId}-20261212-000001`)
    const full = canonicalStateHash(database)
    const routine = registrationRestoreProtectedHash(database)
    const protectedHash = registrationTakeoverProtectedHash(database)
    database.driver.exec("UPDATE registration_authority_takeover_log SET reason='另一合成理由'")
    expect(canonicalStateHash(database)).not.toBe(full)
    expect(registrationRestoreProtectedHash(database)).not.toBe(routine)
    expect(registrationTakeoverProtectedHash(database)).toBe(protectedHash)
    for (const sql of [
      'DELETE FROM registration_authority_takeover_log',
      'UPDATE registration_number_authority SET recovery_generation=NULL',
      "UPDATE registration_number_authority SET recovery_generation='00000000-0000-4000-8000-000000000001'",
      "UPDATE registration_authority_takeover_log SET recovery_generation='00000000-0000-4000-8000-000000000001'",
      "UPDATE registration_authority_takeover_log SET isolation_confirmation=' '",
      "UPDATE registration_authority_takeover_log SET previous_authority_id='Z0000000-0000-4000-8000-000000000001'",
      'DROP TABLE registration_authority_takeover_log',
    ]) {
      database.driver.exec('BEGIN; PRAGMA ignore_check_constraints=ON')
      try { database.driver.exec(sql); expect(issue, sql).toThrowError(expect.objectContaining({ code: 'REGISTRATION_NUMBER_STATE_INVALID' })) }
      finally { database.driver.exec('ROLLBACK; PRAGMA ignore_check_constraints=OFF') }
    }
    database.driver.exec('BEGIN IMMEDIATE')
    try {
      const counters = [{ visitDate: '2026-12-12', highWater: Number.MAX_SAFE_INTEGER - 1 }]
      database.driver.prepare('UPDATE registration_number_counter SET high_water=?').run(Number.MAX_SAFE_INTEGER - 1)
      database.driver.prepare('UPDATE registration_number_authority SET counters_hash=?').run(registrationCountersHash(counters))
      database.driver.exec('COMMIT')
    } catch (error) { database.driver.exec('ROLLBACK'); throw error }
    expect(issue()).toBe(`CM-OP-R${state.authorityId}-20261212-9007199254740991`)
    expect(issue).toThrowError(expect.objectContaining({ code: 'REGISTRATION_NUMBER_EXHAUSTED' }))
  } finally { database.close() }
})

it('接管前全哈希检测篡改，即使文件 SHA 已被同步改写也拒绝', async () => {
  const source = await fixture()
  const path = join(source.backupPath, 'manifest.json')
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  const mainPath = join(source.backupPath, manifest.main.file)
  const database = openClinMeshDatabase({ databasePath: mainPath, busyTimeoutMs: 5000 })
  try { database.driver.exec("UPDATE workspace SET name='合成污染'") } finally { database.close() }
  manifest.main.sha256 = createHash('sha256').update(readFileSync(mainPath)).digest('hex')
  writeFileSync(path, JSON.stringify(manifest))
  await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('BACKUP_SET_IDENTITY_MISMATCH')
  expect(existsSync(source.destinationPath)).toBe(false)
})

it.each(['main', 'sessions', 'marker'])('灾备 %s 发布失败时来源不变、候补保留，半套不能启动或覆盖重试', async phase => {
  const source = await fixture()
  const before = readFileSync(source.databasePath)
  faults.destination = phase === 'main' ? source.destinationPath
    : phase === 'sessions' ? `${source.destinationPath}.sessions.sqlite` : `${source.destinationPath}.session-store.json`
  await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('RESTORE_AUTHORITY_TAKEOVER_FAILED')
  faults.destination = ''
  expect(readFileSync(source.databasePath).equals(before)).toBe(true)
  expect(existsSync(`${source.destinationPath}.session-store.json`)).toBe(false)
  if (phase !== 'main') {
    const partial = openClinMeshDatabase({ databasePath: source.destinationPath, busyTimeoutMs: 5000 })
    try { await expect(prepareLiveSessionStore(partial, `${source.destinationPath}.sessions.sqlite`)).rejects.toThrow('SESSION_SPLIT_INCOMPLETE') }
    finally { partial.close() }
    await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('BACKUP_SET_DESTINATION_EXISTS')
  }
})

it('接管事务外的业务污染被三表投影检测，事务回滚并保留诊断候补', async () => {
  const source = await fixture(database => {
    database.driver.exec(`CREATE TRIGGER synthetic_pollution AFTER UPDATE ON registration_number_authority
      BEGIN UPDATE workspace SET name='接管污染'; END`)
  })
  const before = readFileSync(source.databasePath)
  await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('BACKUP_SET_PROTECTED_STATE_CHANGED')
  expect(readFileSync(source.databasePath).equals(before)).toBe(true)
  expect(existsSync(source.destinationPath)).toBe(false)
})

it('接管遇到已耗尽的安全整数计数整体失败，不发布新权威', async () => {
  const source = await fixture(database => {
    database.driver.prepare('INSERT INTO registration_number_counter VALUES (?,?)').run('2026-12-10', Number.MAX_SAFE_INTEGER)
    database.driver.prepare('UPDATE registration_number_authority SET counters_hash=?').run(registrationCountersHash([
      { visitDate: '2026-12-10', highWater: Number.MAX_SAFE_INTEGER },
    ]))
  })
  const before = readFileSync(source.databasePath)
  await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('安全整数上限')
  expect(readFileSync(source.databasePath).equals(before)).toBe(true)
  expect(existsSync(source.destinationPath)).toBe(false)
})

it.each(['transaction', 'identity'])('灾备 %s 写入失败时不发布，保留候补及来源且不得启动', async phase => {
  const source = await fixture()
  const before = readFileSync(source.databasePath)
  const prepare = Database.prototype.prepare
  let injected = false
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
    if ((phase === 'transaction' && this.name.endsWith('/main.sqlite') && sql.includes('SET authority_id=?'))
      || (phase === 'identity' && this.name.includes('.restore-') && /INSERT INTO.*pi_document_revisions/i.test(sql))) {
      injected = true
      throw new Error(`synthetic ${phase} write failure`)
    }
    return prepare.call(this, sql)
  })
  await expect(runDatabaseCli(takeover(source.restore), {})).rejects.toThrow('RESTORE_AUTHORITY_TAKEOVER_FAILED')
  expect(injected).toBe(true)
  expect(existsSync(source.destinationPath)).toBe(false)
  expect(readFileSync(source.databasePath).equals(before)).toBe(true)
})
