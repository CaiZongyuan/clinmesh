import { randomUUID } from 'node:crypto'
import { canonicalStateHash, registrationTakeoverProtectedHash, type ClinMeshDatabase } from './database.ts'
import { readRegistrationNumberState, registrationCountersHash, RegistrationNumberError } from './registration-numbering.ts'
import { readAuthorityTakeoverLogs, type TakeoverConfirmation } from './registration-takeover-log.ts'
import { sessionStoreError } from './session-store.ts'

export function takeOverRegistrationAuthority(database: ClinMeshDatabase, options: {
  confirmation: TakeoverConfirmation; backupSetId: string; mainBackupSha256: string; sourceStateHash: string; protectedStateHash: string
}) {
  const executedAt = new Date().toISOString()
  const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
  return database.driver.transaction(() => {
    if (canonicalStateHash(database) !== options.sourceStateHash || registrationTakeoverProtectedHash(database) !== options.protectedStateHash) {
      throw sessionStoreError('BACKUP_SET_PROTECTED_STATE_CHANGED', '接管前候补与已验证来源不符')
    }
    const state = readRegistrationNumberState(database)
    const logs = readAuthorityTakeoverLogs(database)
    const used = new Set([state.authorityId, ...logs.flatMap(log => [log.previous_authority_id, log.new_authority_id, log.recovery_generation])])
    let generation = randomUUID()
    for (let attempt = 0; used.has(generation) && attempt < 32; attempt += 1) generation = randomUUID()
    if (used.has(generation)) throw sessionStoreError('REGISTRATION_NUMBER_STATE_INVALID', '不能生成未使用的恢复代次')
    const counters = new Map(state.counters.map(counter => [counter.visitDate, counter.highWater]))
    if (state.counters.some(counter => counter.highWater >= Number.MAX_SAFE_INTEGER)) {
      throw new RegistrationNumberError('REGISTRATION_NUMBER_EXHAUSTED', '接管计数已达安全整数上限')
    }
    const rangeStartDate = state.counters[0]?.visitDate !== undefined && state.counters[0].visitDate < today ? state.counters[0].visitDate : today
    let date = rangeStartDate
    while (date <= today) {
      if (!counters.has(date)) counters.set(date, 0)
      date = new Date(Date.parse(`${date}T00:00:00.000Z`) + 86400000).toISOString().slice(0, 10)
    }
    const save = database.driver.prepare('INSERT INTO registration_number_counter (visit_date, high_water) VALUES (?, ?) ON CONFLICT (visit_date) DO UPDATE SET high_water=excluded.high_water')
    for (const [visitDate, highWater] of counters) save.run(visitDate, highWater)
    database.driver.prepare("UPDATE registration_number_authority SET authority_id=?, recovery_generation=?, status='active', counters_hash=? WHERE singleton=1")
      .run(generation, generation, registrationCountersHash([...counters].map(([visitDate, highWater]) => ({ visitDate, highWater }))))
    const takeoverId = randomUUID()
    database.driver.prepare(`INSERT INTO registration_authority_takeover_log (
      takeover_id, previous_authority_id, new_authority_id, recovery_generation, backup_source, main_backup_sha256,
      source_state_hash, protected_state_hash, reason, isolation_confirmation, range_start_date, range_end_date, executed_at, executed_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      takeoverId, state.authorityId, generation, generation, options.backupSetId, options.mainBackupSha256,
      options.sourceStateHash, options.protectedStateHash, options.confirmation.reason, options.confirmation.isolationConfirmation,
      rangeStartDate, today, executedAt, options.confirmation.executedBy,
    )
    readRegistrationNumberState(database)
    if (registrationTakeoverProtectedHash(database) !== options.protectedStateHash) {
      throw sessionStoreError('BACKUP_SET_PROTECTED_STATE_CHANGED', '接管修改了三张恢复表之外的权威内容')
    }
    return { takeoverId, previousAuthorityId: state.authorityId, newAuthorityId: generation, recoveryGeneration: generation,
      rangeStartDate, rangeEndDate: today, ...options.confirmation, executedAt }
  }).immediate()
}
