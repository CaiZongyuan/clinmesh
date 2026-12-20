import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { agentSessionDetailSchema, LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { createSession, defineDoc, defineTask, type TaskId } from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { runDatabaseCli } from '../src/database-cli.ts'
import { BetterSqliteAdapter } from '../src/infrastructure/agents/better-sqlite-adapter.ts'
import { backupSetManifestSchema } from '../src/infrastructure/sqlite/database-set.ts'
import { canonicalStateHash, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { sessionStoreArtifactPaths } from '../src/infrastructure/sqlite/session-store.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { allocateRegistrationNumber, readRegistrationNumberState } from '../src/infrastructure/sqlite/registration-numbering.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { ClinMeshSessionMetaDoc } from '../src/modules/agent-runtime/application/agent-session-service.ts'
import { AGENT_RUNTIME_PORT, AgentSessionService } from '../src/modules/agent-runtime/index.ts'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/module-catalog.ts'

async function runtimeFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-live-session-runtime-'))
  directories.push(directory)
  const databasePath = join(directory, 'main.sqlite')
  const init = await initializeLiveWorld({ databasePath, adminEmail: 'admin@split.example', adminDisplayName: '合成管理员',
    adminPassword: 'Synthetic-Password-822!', passwordHasher: FAST_TEST_PASSWORD_HASHER })
  const options = {
    assembly: { preset: 'p-01' as const, enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'agent-runtime'] }, authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-secret-822-at-least-32', cursorSecret: 'synthetic-cursor-secret-822-at-least-32',
    databasePath, databaseSynchronous: 'NORMAL' as const, migrationMode: 'verify' as const,
    dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
    passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true,
    trustedOrigins: ['http://localhost'],
  }
  return { directory, databasePath, options, roleId: init.admin.practitionerRoleId,
    actor: { ...init.admin, workspaceId: init.workspaceId, epoch: init.epoch, scenarioRunId: init.scenarioRunId,
      organizationId: init.adminDepartmentId, locationId: init.adminLocationId, roleCode: 'administrator' } }
}

const faults = vi.hoisted(() => ({ failLinkDestination: '' }))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, linkSync: (...args: Parameters<typeof actual.linkSync>) => {
    if (String(args[1]) === faults.failLinkDestination) throw new Error('injected file publication failure')
    return actual.linkSync(...args)
  } }
})

const directories: string[] = []
afterEach(() => {
  faults.failLinkDestination = ''
  vi.restoreAllMocks()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

const HistoryDoc = defineDoc<{ values: string[] }>({
  kind: 'test.split_history', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf',
  initial: () => ({ values: [] }), checkpointWhen: () => false,
})

const FixtureTask = defineTask({
  name: 'test.storage_fixture', version: 1,
  initial: () => ({ phase: 'park' as const }),
  phases: { park: async () => {} }, abort: async () => {},
})

async function legacyFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-session-split-'))
  directories.push(directory)
  const databasePath = join(directory, 'main.sqlite')
  await initializeLiveWorld({ databasePath, adminEmail: 'admin@split.example', adminDisplayName: '合成管理员',
    adminPassword: 'Synthetic-Password-822!', passwordHasher: FAST_TEST_PASSWORD_HASHER })
  const database = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
  const storage = await SqliteStorage.open(BetterSqliteAdapter.openForDatabase(database), { prefix: 'pi_' })
  const session = createSession(storage)
  const conversation = await session.commit(tx => tx.createConversation({ ownership: { kind: 'ownerless' } }), BACKGROUND_CONTEXT)
  await session.commit(async tx => { (await tx.doc(HistoryDoc, conversation.id)).values.push('初始内容') }, BACKGROUND_CONTEXT)
  await session.commit(async tx => { (await tx.doc(HistoryDoc, conversation.id)).values.push('文档增量') }, BACKGROUND_CONTEXT)
  const entry = await session.commit(tx => tx.appendEntry(conversation.id, { kind: 'test.history', data: '合成分支锚点' }), BACKGROUND_CONTEXT)
  const fork = await session.commit(tx => tx.forkConversation(conversation.id, entry.id, { ownership: { kind: 'ownerless' } }), BACKGROUND_CONTEXT)
  const waiter = await session.commit(tx => tx.createTask(FixtureTask, null, { conversationId: fork.id, ownership: { kind: 'conversation' } }), BACKGROUND_CONTEXT)
  const tasks = await session.commit(async tx => {
    await tx.createSubmission({ type: 'input', conversationId: conversation.id, status: 'queued', requestId: 'synthetic-request-822' })
    const child = await tx.createTask(FixtureTask, null, { conversationId: fork.id, ownership: { kind: 'task', taskId: waiter } })
    return { child }
  }, BACKGROUND_CONTEXT)
  await session.close(BACKGROUND_CONTEXT)
  database.driver.prepare("UPDATE pi_tasks SET status='sleeping', record=json_set(record,'$.state.status','sleeping','$.state.until',1799999999999) WHERE id=?").run(tasks.child)
  database.driver.prepare("UPDATE pi_tasks SET status='waiting', record=json_set(record,'$.state.status','waiting','$.state.on',json(?),'$.state.policy','allSettled') WHERE id=?").run(JSON.stringify([tasks.child]), waiter)
  const hash = canonicalStateHash(database)
  const rows = database.driver.prepare('SELECT * FROM pi_document_revisions ORDER BY document_id, seq').all()
  const ids = database.driver.prepare('SELECT * FROM pi_record_ids ORDER BY id').all()
  const preservedTables = Object.fromEntries(['pi_conversations', 'pi_entries', 'pi_tasks', 'pi_submissions'].map(table => [table, database.driver.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]))
  database.close()
  return { directory, databasePath, hash, rows, ids, preservedTables }
}

it('live 新建会话写独立文件，两个实际连接均读回 FULL 和 WAL 保留配置，缺少会话库拒绝重建', async () => {
  const { databasePath, options } = await runtimeFixture()
  const runtime = await createClinMeshRuntime(options)
  try {
    const agentSessions = runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
    if (!(agentSessions instanceof AgentSessionService)) throw new Error('Expected concrete session service')
    expect(runtime.database.driver.pragma('synchronous', { simple: true })).toBe(2)
    expect(await agentSessions.sqliteAdapter.get('PRAGMA synchronous')).toEqual({ synchronous: 2 })
    expect(await agentSessions.sqliteAdapter.get('PRAGMA wal_autocheckpoint')).toEqual({ wal_autocheckpoint: 1000 })
    expect(await agentSessions.sqliteAdapter.get('PRAGMA journal_size_limit')).toEqual({ journal_size_limit: 67108864 })
    expect(existsSync(`${databasePath}.sessions.sqlite`)).toBe(true)
    expect(runtime.database.driver.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'pi_*'").all()).toEqual([])
  } finally { await runtime.close() }
  rmSync(`${databasePath}.sessions.sqlite`)
  await expect(createClinMeshRuntime(options)).rejects.toThrow('SESSION_DATABASE_MISSING')
  expect(existsSync(`${databasePath}.sessions.sqlite`)).toBe(false)
})

it('真实 CLI 成套备份恢复合并现役计数，缺件拒绝且旧权威不可再次使用', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'backup-set')
  const destination = join(source.directory, 'restored.sqlite')
  const manifest = await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  expect(manifest).toMatchObject({ version: 1, worldMode: 'live' })
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try {
    main.driver.transaction(() => allocateRegistrationNumber(main, '2026-12-10')).immediate()
    const restored = await runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup, '--destination', destination], {})
    expect(restored).toMatchObject({ integrity: 'ok' })
    expect(readRegistrationNumberState(main, { allowRetired: true }).status).toBe('retired')
    const candidate = openClinMeshDatabase({ databasePath: destination, busyTimeoutMs: 5000 })
    try {
      expect(candidate.driver.transaction(() => allocateRegistrationNumber(candidate, '2026-12-10')).immediate()).toBe('CM-OP-20261210-000002')
    } finally { candidate.close() }
    expect(existsSync(`${destination}.sessions.sqlite`)).toBe(true)
    await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup, '--destination', `${destination}.again`], {})).rejects.toThrow('retired authority')
  } finally { main.close() }
})

it('live 无完整性证据的旧会话历史可读且继续和 UI 唤醒被拒，新对话仍可调用受控模型', async () => {
  const { options, roleId } = await runtimeFixture()
  let modelCalls = 0
  let responseStage = 0
  const controlled = { ...options, mockTokensPerSecond: 100000, mockResponder: () => {
    modelCalls += 1
    responseStage += 1
    if (responseStage === 1) return fauxAssistantMessage([
      fauxToolCall('tool_search', { query: 'identity_staff_account_list' }),
      fauxToolCall('ui_navigate_workspace', { target: '病历栏' }),
    ], { stopReason: 'toolUse' })
    if (responseStage === 2) return fauxAssistantMessage([fauxToolCall('identity_staff_account_list', {})], { stopReason: 'toolUse' })
    return fauxAssistantMessage([fauxText('合成回复')])
  } }
  async function login(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@split.example', password: 'Synthetic-Password-822!' }) })
    expect(response.status).toBe(200)
    return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  }
  const first = await createClinMeshRuntime(controlled)
  let sessionId: string
  let pendingUiId = ''
  try {
    const cookie = await login(first)
    const response = await first.app.request('/api/agents/sessions', { method: 'POST',
      headers: { cookie, origin: 'http://localhost', 'X-ClinMesh-Practitioner-Role': roleId, 'content-type': 'application/json' }, body: JSON.stringify({ title: '待核查历史' }) })
    expect(response.status, await response.clone().text()).toBe(201)
    sessionId = agentSessionDetailSchema.parse(await response.json()).session.sessionId
    const headers = { cookie, origin: 'http://localhost', 'X-ClinMesh-Practitioner-Role': roleId, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }
    expect((await first.app.request(`/api/agents/sessions/${sessionId}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '等待界面信号' }) })).status).toBe(202)
    await vi.waitFor(async () => {
      const detail = agentSessionDetailSchema.parse(await (await first.app.request(`/api/agents/sessions/${sessionId}`, { headers })).json())
      expect(detail.pendingUiRequests?.length ?? 0, JSON.stringify(detail)).toBeGreaterThan(0)
      pendingUiId = detail.pendingUiRequests![0]!.requestId
    }, { timeout: 8000 })
    const sourceService = first.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
    if (!(sourceService instanceof AgentSessionService)) throw new Error('Expected session service')
    const actor = await first.identity.resolveRequestActor(new Headers(headers), 'GET', '/api/agents/sessions')
    const index = await sourceService.listClinicianSessions(actor, {})
    const id = index.find(item => item.sessionId === sessionId)!.conversationId as import('@earendil-works/pi-durable').ConversationId
    await sourceService.harness.commit(async tx => {
      delete (await tx.doc(ClinMeshSessionMetaDoc, id)).referenceEvidence
    }, BACKGROUND_CONTEXT)
  } finally { await first.close() }
  responseStage = 0
  modelCalls = 0
  const taskFixture = new Database(`${options.databasePath}.sessions.sqlite`)
  taskFixture.exec("UPDATE pi_tasks SET record=json_set(record,'$.state.until',0) WHERE status='sleeping'")
  const parkedTasks = taskFixture.prepare('SELECT * FROM pi_tasks ORDER BY id').all()
  taskFixture.close()
  const second = await createClinMeshRuntime(controlled)
  const reopenedService = second.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopenedService instanceof AgentSessionService)) throw new Error('Expected session service')
  let hisDispatches = 0
  reopenedService.attachHttpDispatcher({ dispatch: async request => {
    hisDispatches += 1
    return second.app.request(request)
  } })
  const uiSignals = vi.spyOn(reopenedService.harness, 'signal')
  try {
    const cookie = await login(second)
    const headers = { cookie, origin: 'http://localhost', 'X-ClinMesh-Practitioner-Role': roleId, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }
    expect((await second.app.request(`/api/agents/sessions/${sessionId}`, { headers })).status).toBe(200)
    const blocked = await second.app.request(`/api/agents/sessions/${sessionId}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '继续' }) })
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ error: { code: 'AGENT_SESSION_UNRECOVERABLE' } })
    expect(modelCalls).toBe(0)
    for (const action of ['retry', 'compact', 'reset', 'stop']) {
      const result = await second.app.request(`/api/agents/sessions/${sessionId}/${action}`, { method: 'POST', headers, body: '{}' })
      expect(result.status, await result.clone().text()).toBe(409)
    }
    const ui = await second.app.request(`/api/agents/sessions/${sessionId}/ui-bridge/${pendingUiId}`, { method: 'POST', headers, body: JSON.stringify({ ok: true }) })
    expect(ui.status, await ui.clone().text()).toBe(409)
    expect(uiSignals).toHaveBeenCalledTimes(0)
    expect(hisDispatches).toBe(0)
    const created = await second.app.request('/api/agents/sessions', { method: 'POST', headers, body: JSON.stringify({ title: '新对话' }) })
    const fresh = agentSessionDetailSchema.parse(await created.json())
    const sent = await second.app.request(`/api/agents/sessions/${fresh.session.sessionId}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '合成新请求' }) })
    expect(sent.status, await sent.clone().text()).toBe(202)
    await vi.waitFor(() => expect(modelCalls).toBeGreaterThan(0))
    let freshUiId = ''
    await vi.waitFor(async () => {
      const detail = agentSessionDetailSchema.parse(await (await second.app.request(`/api/agents/sessions/${fresh.session.sessionId}`, { headers })).json())
      expect(detail.pendingUiRequests?.length ?? 0).toBe(1)
      freshUiId = detail.pendingUiRequests![0]!.requestId
    })
    const freshUi = await second.app.request(`/api/agents/sessions/${fresh.session.sessionId}/ui-bridge/${freshUiId}`, { method: 'POST', headers, body: JSON.stringify({ ok: true }) })
    expect(freshUi.status, await freshUi.clone().text()).toBe(200)
    await vi.waitFor(() => expect(hisDispatches).toBe(1))
    expect(uiSignals).toHaveBeenCalledTimes(1)
    const oldTaskIds = parkedTasks as Array<{ id: number }>
    const verifier = new Database(`${options.databasePath}.sessions.sqlite`, { readonly: true })
    try { expect(verifier.prepare('SELECT * FROM pi_tasks ORDER BY id').all().filter(row => oldTaskIds.some(old => old.id === (row as { id: number }).id))).toEqual(parkedTasks) } finally { verifier.close() }
  } finally { await second.close() }
})

it.each(['path', 'hardlink', 'symlink'])('live 拒绝主库的 %s 别名作为会话库且主库不变', async kind => {
  const { databasePath, options, directory } = await runtimeFixture()
  const before = readFileSync(databasePath)
  const sessionDatabasePath = kind === 'path' ? databasePath : join(directory, `${kind}.sqlite`)
  if (kind === 'hardlink') linkSync(databasePath, sessionDatabasePath)
  if (kind === 'symlink') symlinkSync(databasePath, sessionDatabasePath)
  await expect(createClinMeshRuntime({ ...options, sessionDatabasePath })).rejects.toThrow('SESSION_DATABASE_ALIAS')
  expect(readFileSync(databasePath).equals(before)).toBe(true)
})

it('旧 live 单文件不能自动补空会话库；转换缺少完整运行时表时保留来源', async () => {
  const source = await legacyFixture()
  const { options } = await runtimeFixture()
  await expect(createClinMeshRuntime({ ...options, databasePath: source.databasePath,
    dataGovernance: { runtimeDataDir: source.directory, syncOnBoot: false } })).rejects.toThrow('SESSION_SPLIT_REQUIRED')
  expect(existsSync(`${source.databasePath}.sessions.sqlite`)).toBe(false)
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  main.driver.exec('DROP TABLE pi_submissions')
  main.close()
  await expect(runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})).rejects.toThrow('SESSION_SCHEMA_INVALID')
  const reopened = new Database(source.databasePath)
  try { expect(reopened.prepare('SELECT * FROM pi_record_ids ORDER BY id').all()).toEqual(source.ids) } finally { reopened.close() }
  expect(existsSync(`${source.databasePath}.sessions.sqlite`)).toBe(false)
})

it('成套清单拒绝缺件、非法路径、未知字段、校验损坏和混用集，拒绝前保持现役权威', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifestPath = join(backup, 'manifest.json')
  const text = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(text) as { sessions: { file: string; sha256: string }; backupSetId: string }
  const restore = () => runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup, '--destination', join(source.directory, 'target.sqlite')], {})
  for (const changed of [
    { ...manifest, unknown: true },
    { ...manifest, sessions: { ...manifest.sessions, file: '../escape.sqlite' } },
    { ...manifest, sessions: { ...manifest.sessions, sha256: '0'.repeat(64) } },
    { ...manifest, backupSetId: '00000000-0000-4000-8000-000000000000' },
  ]) {
    writeFileSync(manifestPath, JSON.stringify(changed))
    await expect(restore()).rejects.toThrow()
    expect(existsSync(join(source.directory, 'target.sqlite'))).toBe(false)
  }
  writeFileSync(manifestPath, text)
  rmSync(join(backup, manifest.sessions.file))
  await expect(restore()).rejects.toThrow('BACKUP_SET_CHECKSUM_INVALID')
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
})

it.each(['main', 'sessions'] as const)('恢复拒绝基础文件 SHA 正确但 %s 旁置有效 WAL 的备份，保持现役与未发布目标', async kind => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')))
  const file = manifest[kind]
  const snapshotPath = join(backup, file.file)
  const writer = new Database(snapshotPath, { fileMustExist: true })
  try {
    writer.pragma('journal_mode=WAL')
    writer.pragma('wal_autocheckpoint=0')
    if (kind === 'sessions') writer.exec("UPDATE pi_entries SET record=json_set(record,'$.data','未登记的 WAL 会话内容')")
    else writer.prepare('UPDATE workspace SET name=?').run('未登记的 WAL 主库内容')
    expect(statSync(`${snapshotPath}-wal`).size).toBeGreaterThan(0)
    expect(createHash('sha256').update(readFileSync(snapshotPath)).digest('hex')).toBe(file.sha256)
    const reader = new Database(snapshotPath, { readonly: true, fileMustExist: true })
    try {
      if (kind === 'sessions') {
        expect(reader.prepare("SELECT json_extract(record,'$.data') AS data FROM pi_entries").all()).toContainEqual({ data: '未登记的 WAL 会话内容' })
        expect(reader.prepare('SELECT record FROM pi_entries').all()).toEqual(writer.prepare('SELECT record FROM pi_entries').all())
      } else expect(reader.prepare('SELECT name FROM workspace').get()).toEqual({ name: '未登记的 WAL 主库内容' })
    } finally { reader.close() }
    const destination = join(source.directory, 'target.sqlite')
    await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
      '--destination', destination], {})).rejects.toThrow('BACKUP_SET_CHECKSUM_INVALID')
    const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
    try { expect(readRegistrationNumberState(main).status).toBe('active'); expect(canonicalStateHash(main)).toBe(source.hash) } finally { main.close() }
    for (const path of sessionStoreArtifactPaths(destination, `${destination}.sessions.sqlite`)) expect(existsSync(path)).toBe(false)
  } finally { writer.close() }
})

it.each(['main', 'sessions'] as const)('恢复拒绝 %s 备份的孤立 SHM 占位且不发布任何目标', async kind => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')))
  const sidecar = `${join(backup, manifest[kind].file)}-shm`
  writeFileSync(sidecar, 'unlisted synthetic SHM')
  const destination = join(source.directory, 'target.sqlite')
  await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
    '--destination', destination], {})).rejects.toThrow('BACKUP_SET_CHECKSUM_INVALID')
  expect(readFileSync(sidecar, 'utf8')).toBe('unlisted synthetic SHM')
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
  for (const path of sessionStoreArtifactPaths(destination, `${destination}.sessions.sqlite`)) expect(existsSync(path)).toBe(false)
})

it('恢复校验后的两份来源变化不进入隔离候补，会话仍与清单内容一致', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')))
  const snapshotPath = join(backup, manifest.sessions.file)
  const rows = source.preservedTables.pi_entries
  const originalBackup = Database.prototype.backup
  let writer: Database.Database | undefined
  let mainWriter: Database.Database | undefined
  vi.spyOn(Database.prototype, 'backup').mockImplementation(function (this: Database.Database, ...args: Parameters<Database.Database['backup']>) {
    if (writer === undefined) {
      writer = new Database(snapshotPath, { fileMustExist: true })
      writer.pragma('journal_mode=WAL')
      writer.pragma('wal_autocheckpoint=0')
      writer.exec("UPDATE pi_entries SET record=json_set(record,'$.data','校验后追加的 WAL 内容')")
      mainWriter = new Database(join(backup, manifest.main.file), { fileMustExist: true })
      mainWriter.pragma('journal_mode=WAL')
      mainWriter.pragma('wal_autocheckpoint=0')
      mainWriter.prepare('UPDATE workspace SET name=?').run('校验后追加的 WAL 主库内容')
    }
    return originalBackup.apply(this, args)
  })
  try {
    const destination = join(source.directory, 'target.sqlite')
    await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
      '--destination', destination], {})).resolves.toMatchObject({ integrity: 'ok', canonicalStateHash: source.hash })
    expect(writer).toBeDefined()
    expect(createHash('sha256').update(readFileSync(snapshotPath)).digest('hex')).toBe(manifest.sessions.sha256)
    expect(statSync(`${snapshotPath}-wal`).size).toBeGreaterThan(0)
    const restored = new Database(`${destination}.sessions.sqlite`, { readonly: true, fileMustExist: true })
    try { expect(restored.prepare('SELECT * FROM pi_entries ORDER BY id').all()).toEqual(rows) } finally { restored.close() }
  } finally { try { writer?.close() } finally { mainWriter?.close() } }
})

it('恢复第二文件发布失败保持旧权威退休，半套主库不能启动且不覆盖源会话', async () => {
  const { databasePath, options, directory } = await runtimeFixture()
  const runtime = await createClinMeshRuntime(options)
  await runtime.close()
  const backup = join(directory, 'set')
  await runDatabaseCli(['backup', '--database', databasePath, '--output', backup], {})
  const sessionBefore = readFileSync(`${databasePath}.sessions.sqlite`)
  const destination = join(directory, 'partial.sqlite')
  faults.failLinkDestination = `${destination}.sessions.sqlite`
  await expect(runDatabaseCli(['restore', '--authority-database', databasePath, '--backup', backup, '--destination', destination], {})).rejects.toThrow('previous writer remains retired')
  faults.failLinkDestination = ''
  expect(existsSync(destination)).toBe(true)
  expect(existsSync(`${destination}.session-store.json`)).toBe(false)
  expect(readFileSync(`${databasePath}.sessions.sqlite`)).toEqual(sessionBefore)
  await expect(createClinMeshRuntime({ ...options, databasePath: destination })).rejects.toThrow('SESSION_SPLIT_INCOMPLETE')
  const old = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(old, { allowRetired: true }).status).toBe('retired') } finally { old.close() }
})

it('转换在目标发布失败和旧表退役失败时保持完整可恢复来源，不允许启动旧单文件', async () => {
  const source = await legacyFixture()
  faults.failLinkDestination = `${source.databasePath}.sessions.sqlite`
  const split = () => runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  await expect(split()).rejects.toThrow('SESSION_SPLIT_FAILED')
  faults.failLinkDestination = ''
  const exec = Database.prototype.exec
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
    if (sql.startsWith('DROP TABLE "pi_')) throw new Error('injected retirement failure')
    return exec.call(this, sql)
  })
  await expect(split()).rejects.toThrow('SESSION_SPLIT_FAILED')
  vi.restoreAllMocks()
  const old = new Database(source.databasePath)
  try {
    expect(old.prepare('SELECT * FROM pi_record_ids ORDER BY id').all()).toEqual(source.ids)
    expect(old.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'pi_*'").all()).toHaveLength(9)
  } finally { old.close() }
})

it('离线转换拒绝倒退的分配序列并保留九表来源', async () => {
  const source = await legacyFixture()
  const main = new Database(source.databasePath)
  main.exec('UPDATE pi_durable_metadata SET next_seq=1')
  main.close()
  await expect(runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})).rejects.toThrow('SESSION_ID_STATE_INVALID')
  expect(existsSync(`${source.databasePath}.session-store.json`)).toBe(false)
})

it('live WAL 保留阈值允许长读者阻塞时增长，读者释放后 checkpoint 才截断', async () => {
  const { databasePath, options } = await runtimeFixture()
  const runtime = await createClinMeshRuntime(options)
  const reader = new Database(`${databasePath}.sessions.sqlite`)
  const adapter = runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(adapter instanceof AgentSessionService)) throw new Error('Expected session service')
  try {
    await adapter.sqliteAdapter.exec('PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=4096;')
    reader.exec('BEGIN')
    reader.prepare('SELECT * FROM pi_documents').all()
    for (let index = 0; index < 10; index += 1) {
      await adapter.sqliteAdapter.run('UPDATE pi_durable_metadata SET next_seq=next_seq+1')
    }
    const checkpoint = await adapter.sqliteAdapter.get<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(checkpoint?.busy).toBe(1)
    expect(statSync(`${databasePath}.sessions.sqlite-wal`).size).toBeGreaterThan(4096)
    reader.exec('ROLLBACK')
    expect(await adapter.sqliteAdapter.get('PRAGMA wal_checkpoint(TRUNCATE)')).toMatchObject({ busy: 0 })
    expect(statSync(`${databasePath}.sessions.sqlite-wal`).size).toBe(0)
  } finally { if (reader.inTransaction) reader.exec('ROLLBACK'); reader.close(); await runtime.close() }
})

it('成套恢复计数未变时完整主库哈希一致，并在退休前拒绝现存目标', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const destination = join(source.directory, 'target.sqlite')
  writeFileSync(destination, 'occupied')
  const restore = () => runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup, '--destination', destination], {})
  await expect(restore()).rejects.toThrow('BACKUP_SET_DESTINATION_EXISTS')
  expect(readFileSync(destination, 'utf8')).toBe('occupied')
  rmSync(destination)
  symlinkSync(join(source.directory, 'missing.sqlite'), destination)
  await expect(restore()).rejects.toThrow('BACKUP_SET_DESTINATION_EXISTS')
  rmSync(destination)
  expect(await restore()).toMatchObject({ canonicalStateHash: source.hash, integrity: 'ok' })
})

it.each(['parent-alias', 'completion-path', 'wal-path', 'shm-path', 'nested-session', 'nested-main', 'nested-marker'])('恢复预检拒绝 %s 的未创建目标冲突且保留现役权威', async kind => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const actual = join(source.directory, 'actual')
  mkdirSync(actual)
  const alias = join(source.directory, 'alias')
  symlinkSync(actual, alias, 'dir')
  const destination = kind === 'nested-main' ? join(actual, 'session.sqlite', 'main.sqlite') : join(actual, 'new.sqlite')
  const sessions = { 'parent-alias': join(alias, 'new.sqlite'), 'completion-path': `${destination}.session-store.json`,
    'wal-path': `${destination}-wal`, 'shm-path': `${destination}-shm`,
    'nested-session': join(destination, 'sessions.sqlite'), 'nested-main': join(actual, 'session.sqlite'),
    'nested-marker': join(`${destination}.session-store.json`, 'sessions.sqlite') }[kind]!
  await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
    '--destination', destination, '--session-database', sessions], {})).rejects.toThrow('SESSION_DATABASE_ALIAS')
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
})

it('恢复预检核对主库实际权威与配对声明，哈希自洽也不能接受身份错配', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifestPath = join(backup, 'manifest.json')
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
  const snapshotPath = join(backup, manifest.main.file)
  for (const path of [source.databasePath, snapshotPath]) {
    const database = openClinMeshDatabase({ databasePath: path, busyTimeoutMs: 5000 })
    try {
      database.driver.prepare('UPDATE registration_number_authority SET authority_id=?').run('12345678-1234-4234-8234-123456789012')
      if (path === snapshotPath) manifest.main.canonicalStateHash = canonicalStateHash(database)
    } finally { database.close() }
  }
  manifest.main.sha256 = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex')
  writeFileSync(manifestPath, JSON.stringify(manifest))
  await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
    '--destination', join(source.directory, 'target.sqlite')], {})).rejects.toThrow('BACKUP_SET_IDENTITY_MISMATCH')
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
})

it('在线会话备份允许快照期间另一连接继续提交，候补仍自洽', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = Database.prototype.backup
  let writes = 0
  vi.spyOn(Database.prototype, 'backup').mockImplementation(function (this: Database.Database, ...args: Parameters<Database.Database['backup']>) {
    if (this.name === `${source.databasePath}.sessions.sqlite`) {
      const writer = new Database(this.name)
      try { writer.exec('UPDATE pi_durable_metadata SET next_seq=next_seq+1'); writes += 1 } finally { writer.close() }
    }
    if (this.name === source.databasePath) {
      const writer = new Database(this.name)
      try { writer.prepare('UPDATE workspace SET name=?').run('合成医院并发维护名称'); writes += 1 } finally { writer.close() }
    }
    return backup.apply(this, args)
  })
  await expect(runDatabaseCli(['backup', '--database', source.databasePath, '--output', join(source.directory, 'set')], {})).resolves.toMatchObject({ version: 1, main: { canonicalStateHash: source.hash } })
  expect(writes).toBe(2)
})

it('旧版 live 主库可先离线拆分再迁移，不形成前置条件循环', async () => {
  const source = await legacyFixture()
  const database = new Database(source.databasePath)
  database.exec("DELETE FROM workspace_actor WHERE actor_id='actor-clinician-assistant'; DELETE FROM schema_migration WHERE migration_id='0152_clinician-assistant-actor.sql'")
  database.close()
  await expect(runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})).resolves.toMatchObject({ worldMode: 'live' })
  await expect(runDatabaseCli(['migrate', '--database', source.databasePath], {})).resolves.toMatchObject({ applied: ['0152_clinician-assistant-actor.sql'] })
})

it('退休备份在转移现役权威前拒绝，禁止可预判的全哈希失败停掉现役库', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  const active = join(source.directory, 'active.sqlite')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  await runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup, '--destination', active], {})
  const retiredBackup = join(source.directory, 'retired-set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', retiredBackup], {})
  await expect(runDatabaseCli(['restore', '--authority-database', active, '--backup', retiredBackup,
    '--destination', join(source.directory, 'again.sqlite')], {})).rejects.toThrow('REGISTRATION_NUMBER_RECOVERY_UNVERIFIED')
  const main = openClinMeshDatabase({ databasePath: active, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
})

it('live 无证据子任务与等待父任务到期后零副作用，核查通过的旧后台任务及新任务均正常派发 HIS 和 UI 通知', async () => {
  const { options, actor } = await runtimeFixture()
  const effects: Array<{ source: string; channel: string }> = []
  const dispatcher = { dispatch: async (request: Request) => {
    effects.push({ source: new URL(request.url).pathname, channel: 'his' })
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  } }
  const EffectTask = defineTask<string, { phase: 'park' | 'effect' }, null>({
    name: 'test.recovery_effect', version: 1, initial: input => ({ phase: input === 'new' ? 'effect' : 'park' }),
    phases: {
      park: async (_task, runtime, context) => runtime.sleepUntil(Date.now() + 60000, { phase: 'effect' }, context),
      effect: async (task, runtime, context) => {
        await dispatcher.dispatch(new Request(`https://synthetic.invalid/${task.input}`))
        effects.push({ source: `/${task.input}`, channel: 'ui' })
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      },
    },
    abort: async (_task, runtime, context) => { await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context) },
  })
  let oldChild: TaskId | undefined
  let verifiedTaskId: TaskId | undefined
  const ParentTask = defineTask<null, { phase: 'spawn' | 'after' }, null>({
    name: 'test.recovery_parent', version: 1, initial: () => ({ phase: 'spawn' }),
    phases: {
      spawn: async (task, runtime, context) => {
        await runtime.commit(async tx => {
          oldChild = await tx.createTask(EffectTask, 'old', { ownership: { kind: 'task', taskId: task.id } })
          return { status: 'waiting', on: [oldChild], policy: 'allSettled', checkpoint: { phase: 'after' } }
        }, context)
      },
      after: async (_task, runtime, context) => {
        effects.push({ source: '/old-parent', channel: 'background' })
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
      },
    },
    abort: async (_task, runtime, context) => { await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context) },
  })
  const configured = { ...options, codemodeRuntimeLoader: async () => ({
    extension: { name: 'test.recovery_tasks', tasks: [EffectTask, ParentTask] }, tools: [], close: async () => {},
  }) }
  const first = await createClinMeshRuntime(configured)
  const service = first.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  try {
    await service.updateExecutionPolicy(actor, { codeExecutionEnabled: true })
    const created = await service.createClinicianSession(actor, { title: '合成后台子任务' })
    const conversation = await service.harness.conversation(created.session.conversationId as import('@earendil-works/pi-durable').ConversationId, BACKGROUND_CONTEXT)
    if (conversation === undefined) throw new Error('Missing fixture conversation')
    await service.harness.commit(async tx => { delete (await tx.doc(ClinMeshSessionMetaDoc, conversation.id)).referenceEvidence }, BACKGROUND_CONTEXT)
    await conversation.commit(tx => tx.createTask(ParentTask, null, { ownership: { kind: 'conversation' }, background: true }), BACKGROUND_CONTEXT)
    const verified = await service.createClinicianSession(actor, { title: '核查通过的后台会话' })
    const verifiedConversation = await service.harness.conversation(verified.session.conversationId as import('@earendil-works/pi-durable').ConversationId, BACKGROUND_CONTEXT)
    if (verifiedConversation === undefined) throw new Error('Missing verified conversation')
    verifiedTaskId = await verifiedConversation.commit(tx => tx.createTask(EffectTask, 'verified', { ownership: { kind: 'conversation' }, background: true }), BACKGROUND_CONTEXT)
    service.harness.resume()
    await vi.waitFor(async () => {
      expect((await service.harness.getTask(verifiedTaskId!, BACKGROUND_CONTEXT))?.state.status).toBe('sleeping')
    })
    await vi.waitFor(async () => {
      expect(oldChild).toBeDefined()
      expect((await service.harness.getTask(oldChild!, BACKGROUND_CONTEXT))?.state.status).toBe('sleeping')
    })
  } finally { await first.close() }
  const fixture = new Database(`${options.databasePath}.sessions.sqlite`)
  fixture.exec("UPDATE pi_tasks SET record=json_set(record,'$.state.until',0) WHERE status='sleeping'")
  fixture.close()
  const second = await createClinMeshRuntime(configured)
  const reopened = second.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopened instanceof AgentSessionService)) throw new Error('Expected session service')
  reopened.attachHttpDispatcher(dispatcher)
  try {
    await reopened.harness.waitForTask(verifiedTaskId!, BACKGROUND_CONTEXT)
    expect(effects).toEqual([{ source: '/verified', channel: 'his' }, { source: '/verified', channel: 'ui' }])
    const fresh = await reopened.createClinicianSession(actor, { title: '新后台对话' })
    const conversation = await reopened.harness.conversation(fresh.session.conversationId as import('@earendil-works/pi-durable').ConversationId, BACKGROUND_CONTEXT)
    if (conversation === undefined) throw new Error('Missing fresh conversation')
    const taskId = await conversation.commit(tx => tx.createTask(EffectTask, 'new', { ownership: { kind: 'conversation' }, background: true }), BACKGROUND_CONTEXT)
    reopened.harness.resume()
    await reopened.harness.waitForTask(taskId, BACKGROUND_CONTEXT)
    expect(effects).toEqual([{ source: '/verified', channel: 'his' }, { source: '/verified', channel: 'ui' }, { source: '/new', channel: 'his' }, { source: '/new', channel: 'ui' }])
    expect((await reopened.harness.getTask(oldChild!, BACKGROUND_CONTEXT))?.state.status).toBe('sleeping')
  } finally { await second.close() }
})

it.each(['authority-wal-main', 'authority-wal-session', 'authority-session-wal', 'backup-main-wal', 'backup-session-shm'])('恢复预检保护来源文件组 %s 且不退休现役', async kind => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  await runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')))
  const destination = kind === 'authority-wal-main' ? `${source.databasePath}-wal` : join(source.directory, 'target.sqlite')
  const sessions = { 'authority-wal-main': `${destination}.sessions.sqlite`, 'authority-wal-session': `${source.databasePath}-wal`,
    'authority-session-wal': `${source.databasePath}.sessions.sqlite-wal`, 'backup-main-wal': `${join(backup, manifest.main.file)}-wal`,
    'backup-session-shm': `${join(backup, manifest.sessions.file)}-shm` }[kind]!
  await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
    '--destination', destination, '--session-database', sessions], {})).rejects.toThrow('SESSION_DATABASE_ALIAS')
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active') } finally { main.close() }
})

it.each(['-wal', '-shm'])('离线转换拒绝目标的既存 %s，不消费残留日志或退役来源', async suffix => {
  const source = await legacyFixture()
  const residue = `${source.databasePath}.sessions.sqlite${suffix}`
  writeFileSync(residue, 'occupied synthetic sidecar')
  await expect(runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})).rejects.toThrow('SESSION_DESTINATION_EXISTS')
  expect(readFileSync(residue, 'utf8')).toBe('occupied synthetic sidecar')
  const main = new Database(source.databasePath)
  try { expect(main.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'pi_*'").all()).toHaveLength(9) } finally { main.close() }
})

it.each(['copy', 'verification'])('离线转换 %s 阶段故障保留九表且可从原来源重新转换', async phase => {
  const source = await legacyFixture()
  const exec = Database.prototype.exec
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
    if (phase === 'copy' && sql.startsWith('INSERT INTO "pi_record_ids" SELECT')) throw new Error('injected copy failure')
    const result = exec.call(this, sql)
    if (phase === 'verification' && sql === 'DETACH DATABASE source') exec.call(this, 'UPDATE pi_durable_metadata SET next_seq=next_seq+1')
    return result
  })
  const split = () => runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  await expect(split()).rejects.toThrow('SESSION_SPLIT_FAILED')
  vi.restoreAllMocks()
  const main = new Database(source.databasePath)
  try { expect(main.prepare('SELECT * FROM pi_record_ids ORDER BY id').all()).toEqual(source.ids) } finally { main.close() }
  expect(existsSync(`${source.databasePath}.session-store.json`)).toBe(false)
  await expect(split()).resolves.toMatchObject({ worldMode: 'live' })
})

it('备份清单发布失败不产生完成备份且保留来源权威，半套备份不能恢复', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const backup = join(source.directory, 'set')
  faults.failLinkDestination = join(backup, 'manifest.json')
  await expect(runDatabaseCli(['backup', '--database', source.databasePath, '--output', backup], {})).rejects.toThrow('injected file publication failure')
  faults.failLinkDestination = ''
  expect(existsSync(join(backup, 'manifest.json'))).toBe(false)
  await expect(runDatabaseCli(['restore', '--authority-database', source.databasePath, '--backup', backup,
    '--destination', join(source.directory, 'target.sqlite')], {})).rejects.toThrow()
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  try { expect(readRegistrationNumberState(main).status).toBe('active'); expect(canonicalStateHash(main)).toBe(source.hash) } finally { main.close() }
})

it('离线 CLI 拆分完整运行时集合并保留文档增量、ID 状态和主库 canonical', async () => {
  const source = await legacyFixture()
  await runDatabaseCli(['session-split', '--database', source.databasePath, '--confirm', 'writers-stopped'], {})
  const main = openClinMeshDatabase({ databasePath: source.databasePath, busyTimeoutMs: 5000 })
  const sessions = new Database(`${source.databasePath}.sessions.sqlite`, { fileMustExist: true })
  try {
    expect(canonicalStateHash(main)).toBe(source.hash)
    expect(main.driver.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'pi_*'").all()).toEqual([])
    expect(sessions.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'pi_*'").all()).toHaveLength(9)
    expect(sessions.prepare('SELECT * FROM pi_document_revisions ORDER BY document_id, seq').all()).toEqual(expect.arrayContaining(source.rows))
    expect(sessions.prepare('SELECT * FROM pi_record_ids ORDER BY id').all()).toEqual(expect.arrayContaining(source.ids))
    for (const [table, rows] of Object.entries(source.preservedTables)) {
      expect(sessions.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(rows)
    }
    expect(existsSync(`${source.databasePath}.session-store.json`)).toBe(true)
    expect(JSON.parse(readFileSync(`${source.databasePath}.session-store.json`, 'utf8'))).toMatchObject({ version: 1, worldMode: 'live' })
  } finally { sessions.close(); main.close() }
})
