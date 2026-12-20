import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { applyMigrations, backupDatabase, canonicalStateHash, openClinMeshDatabase, registrationTakeoverProtectedHash,
  type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { takeOverRegistrationAuthority } from '../src/infrastructure/sqlite/registration-authority-takeover.ts'
import { allocateRegistrationNumber, readRegistrationNumberState } from '../src/infrastructure/sqlite/registration-numbering.ts'

const directories: string[] = []
const databases: ClinMeshDatabase[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const database of databases.splice(0)) if (database.driver.open) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function open(path: string) {
  const database = openClinMeshDatabase({ databasePath: path, busyTimeoutMs: 5000 })
  databases.push(database)
  return database
}

function issue(database: ClinMeshDatabase) {
  return database.driver.transaction(() => allocateRegistrationNumber(database, '2026-12-10')).immediate()
}

function takeover(database: ClinMeshDatabase) {
  return takeOverRegistrationAuthority(database, {
    confirmation: { mode: 'disaster-recovery', reason: '合成损毁演练', executedBy: '合成运维甲',
      isolationConfirmation: 'SYN-832 / 旧节点隔离封存，其他实例已停用，唯一接管已确认' },
    backupSetId: randomUUID(), mainBackupSha256: 'a'.repeat(64), sourceStateHash: canonicalStateHash(database),
    protectedStateHash: registrationTakeoverProtectedHash(database),
  })
}

it.each([
  { source: 'current', rollback: 'generation' }, { source: 'current', rollback: 'original' },
  { source: 'earlier-backup', rollback: 'generation' }, { source: 'earlier-backup', rollback: 'original' },
])('从 $source 接管后拒绝回退 $rollback 权威，不能再次发行已用号码', async ({ source, rollback }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'))
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-832-numbering-guard-'))
  directories.push(directory)
  const database = open(join(directory, 'main.sqlite'))
  applyMigrations(database)
  const original = readRegistrationNumberState(database)
  const ordinaryNumber = issue(database)
  const first = takeover(database)
  const backupPath = join(directory, 'first-generation.sqlite')
  await backupDatabase(database, backupPath)
  const issuedNumber = issue(database)
  expect(issuedNumber).toBe(`CM-OP-R${first.recoveryGeneration}-20261210-000002`)
  const candidate = source === 'current' ? database : open(backupPath)
  const second = takeover(candidate)
  expect(second.previousAuthorityId).toBe(first.newAuthorityId)
  candidate.driver.exec('BEGIN IMMEDIATE')
  try { expect(issue(candidate)).toMatch(new RegExp(`^CM-OP-R${second.recoveryGeneration}-20261210-`)) }
  finally { candidate.driver.exec('ROLLBACK') }
  const validHash = canonicalStateHash(candidate)
  const previous = rollback === 'generation'
    ? { authorityId: first.newAuthorityId, recoveryGeneration: first.recoveryGeneration }
    : { authorityId: original.authorityId, recoveryGeneration: null }
  candidate.driver.exec('BEGIN IMMEDIATE')
  try {
    candidate.driver.prepare('UPDATE registration_number_authority SET authority_id=?, recovery_generation=?')
      .run(previous.authorityId, previous.recoveryGeneration)
    const before = canonicalStateHash(candidate)
    expect(() => issue(candidate), `拒绝复用 ${previous.recoveryGeneration === null ? ordinaryNumber : issuedNumber}`)
      .toThrowError(expect.objectContaining({ code: 'REGISTRATION_NUMBER_STATE_INVALID' }))
    expect(canonicalStateHash(candidate)).toBe(before)
  } finally { candidate.driver.exec('ROLLBACK') }
  expect(canonicalStateHash(candidate)).toBe(validHash)
  expect(readRegistrationNumberState(candidate).recoveryGeneration).toBe(second.recoveryGeneration)
})
