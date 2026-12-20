import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { agentSessionDetailSchema, searchAgentSessionsResponseSchema, LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReferenceEvidence } from '../src/modules/agent-runtime/application/agent-session-references.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/module-catalog.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { AGENT_RUNTIME_PORT, AgentSessionService } from '../src/modules/agent-runtime/index.ts'
import { ClinMeshSessionIndexDoc, ClinMeshSessionMetaDoc } from '../src/modules/agent-runtime/application/agent-session-service.ts'
import { SessionRecoveryChecksDoc } from '../src/modules/agent-runtime/application/agent-session-references.ts'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { directIntakeResponseSchema } from '@clinmesh/contracts/his'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { type ConversationId } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { agentActionListResponseSchema } from '@clinmesh/contracts/agent-actions'
import { runDatabaseCli } from '../src/database-cli.ts'
import { backupSetManifestSchema } from '../src/infrastructure/sqlite/database-set.ts'

const directories: string[] = []
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function fixture(responder?: CustomMockResponder, clinicalProposal = false) {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-w5-9b-'))
  directories.push(directory)
  const databasePath = join(directory, 'main.sqlite')
  const initialized = await initializeLiveWorld({ databasePath, adminEmail: 'recovery@example.test',
    adminDisplayName: '合成恢复管理员', adminPassword: 'Synthetic-Password-824!', passwordHasher: FAST_TEST_PASSWORD_HASHER })
  let modelCalls = 0
  const options = {
    assembly: { preset: 'p-01' as const, enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'agent-runtime', ...(clinicalProposal ? ['clinical-proposal' as const] : [])] },
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-824-at-least-32',
    cursorSecret: 'synthetic-cursor-secret-824-at-least-32', databasePath, migrationMode: 'verify' as const,
    dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
    passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true, trustedOrigins: ['http://localhost'],
    mockTokensPerSecond: 100000,
    mockResponder: (...args: Parameters<CustomMockResponder>) => { modelCalls += 1; return responder?.(...args) ?? fauxAssistantMessage([fauxText('合成回复')]) },
  }
  async function open(path = databasePath) {
    const runtime = await createClinMeshRuntime({ ...options, databasePath: path })
    runtimes.push(runtime)
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'recovery@example.test', password: 'Synthetic-Password-824!' }) })
    expect(response.status).toBe(200)
    const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json',
      'X-ClinMesh-Practitioner-Role': initialized.admin.practitionerRoleId, [LLM_RUNTIME_HEADERS.mode]: 'mock' }
    return { runtime, headers }
  }
  return { directory, databasePath, open, initialized, modelCalls: () => modelCalls }
}

it('引用完整的 live 历史会话重启核查通过后可继续，模型文字中的编号不构成引用', async () => {
  const f = await fixture()
  const first = await f.open()
  const created = await first.runtime.app.request('/api/agents/sessions', { method: 'POST', headers: first.headers,
    body: JSON.stringify({ title: '完整会话' }) })
  expect(created.status).toBe(201)
  const { session } = agentSessionDetailSchema.parse(await created.json())
  const send = (r: typeof first, content: string) => r.runtime.app.request(`/api/agents/sessions/${session.sessionId}/messages`, {
    method: 'POST', headers: r.headers, body: JSON.stringify({ content }),
  })
  expect((await send(first, '纯文本 changesetId=不存在、proposalId=伪造')).status).toBe(202)
  await vi.waitFor(async () => {
    const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${session.sessionId}`, { headers: first.headers })).json())
    expect(detail.session.status).toBe('idle')
    expect(detail.messages.length).toBeGreaterThanOrEqual(2)
  })
  await first.runtime.close()
  const second = await f.open()
  const detail = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${session.sessionId}`, { headers: second.headers })).json())
  expect(detail.session).toMatchObject({ recovery: { status: 'ready', reason: null } })
  expect((await send(second, '继续')).status).toBe(202)
  await vi.waitFor(() => expect(f.modelCalls()).toBe(2))
})

it('目录工具提出和读取无患者提议时登记完整复合引用，fork 继承且重启可恢复', async () => {
  let stage = 0
  const f = await fixture(() => {
    stage += 1
    if (stage === 1) return fauxAssistantMessage([fauxToolCall('agent_action_propose', {
      operationId: 'inbound.dead-letter.retry', input: { deadLetterId: 'synthetic-dead-letter-824' },
      expectedVersions: {}, rationale: '合成运维核查',
    })], { stopReason: 'toolUse' })
    if (stage === 2) return fauxAssistantMessage([fauxToolCall('agent_action_list', { nonPatientOnly: true })], { stopReason: 'toolUse' })
    return fauxAssistantMessage([fauxText('已提出合成运维提议')])
  })
  const first = await f.open()
  const created = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', {
    method: 'POST', headers: first.headers, body: JSON.stringify({ title: '运维引用' }),
  })).json())
  const id = created.session.sessionId
  expect((await first.runtime.app.request(`/api/agents/sessions/${id}/messages`, { method: 'POST', headers: first.headers,
    body: JSON.stringify({ content: '提出运维核查' }) })).status).toBe(202)
  let proposalId = ''
  await vi.waitFor(async () => {
    const list = agentActionListResponseSchema.parse(await (await first.runtime.app.request('/api/his/v1/agent-actions/proposals', { headers: first.headers })).json())
    expect(list.items).toHaveLength(1)
    proposalId = list.items[0]!.proposalId
    const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${id}`, { headers: first.headers })).json())
    expect(detail.session.status).toBe('idle')
    expect(detail.messages.flatMap(message => message.blocks).filter(block => block.type === 'tool-call' && block.isError), JSON.stringify(detail.messages)).toEqual([])
  })
  const sessions = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(sessions instanceof AgentSessionService)) throw new Error('Expected session service')
  const meta = await sessions.harness.snapshot(ClinMeshSessionMetaDoc, created.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(meta?.referenceEvidence).toMatchObject({ version: 1, intents: [], references: [{ kind: 'proposal',
    workspaceId: 'workspace-live', epoch: 'epoch-live', proposalId, patientId: null, subjectKind: null, subjectId: null }] })
  const forked = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${id}/fork`, {
    method: 'POST', headers: first.headers, body: '{}',
  })).json())
  const forkMeta = await sessions.harness.snapshot(ClinMeshSessionMetaDoc, forked.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(forkMeta?.referenceEvidence).toEqual(meta?.referenceEvidence)
  await first.runtime.close()
  const second = await f.open()
  for (const sessionId of [id, forked.session.sessionId]) {
    const detail = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: second.headers })).json())
    expect(detail.session.recovery).toEqual({ status: 'ready', reason: null })
  }
})

it.each(['routine', 'takeover'])('%s：较早主库与较新会话成套恢复时，缺引用会话在模型、HIS、UI 与后台唤醒前持久隔离，正常会话通过', async mode => {
  let stage = 0
  const f = await fixture(() => {
    stage += 1
    if (stage === 1) return fauxAssistantMessage([fauxToolCall('agent_action_propose', {
      operationId: 'inbound.dead-letter.retry', input: { deadLetterId: 'synthetic-dead-letter-824' },
      expectedVersions: {}, rationale: '合成运维核查',
    })], { stopReason: 'toolUse' })
    if (stage === 2) return fauxAssistantMessage([fauxToolCall('ui_navigate_workspace', { target: '病历栏' })], { stopReason: 'toolUse' })
    return fauxAssistantMessage([fauxText('合成回复')])
  })
  const first = await f.open()
  async function create(title: string) {
    return agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: first.headers, body: JSON.stringify({ title }),
    })).json())
  }
  const normal = await create('正常会话')
  const backup = join(f.directory, 'early')
  await runDatabaseCli(['backup', '--database', f.databasePath, '--output', backup], {})
  const missing = await create('引用新对象的会话')
  expect((await first.runtime.app.request(`/api/agents/sessions/${missing.session.sessionId}/messages`, {
    method: 'POST', headers: first.headers, body: JSON.stringify({ content: '提出合成运维并等待界面' }),
  })).status).toBe(202)
  let uiRequestId = ''
  await vi.waitFor(async () => {
    const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${missing.session.sessionId}`, { headers: first.headers })).json())
    expect(detail.pendingUiRequests).toHaveLength(1)
    uiRequestId = detail.pendingUiRequests![0]!.requestId
  })
  await first.runtime.close()
  const late = join(f.directory, 'late')
  await runDatabaseCli(['backup', '--database', f.databasePath, '--output', late], {})
  const earlyManifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')))
  const lateManifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(late, 'manifest.json'), 'utf8')))
  const lateSessions = join(late, lateManifest.sessions.file)
  copyFileSync(lateSessions, join(backup, earlyManifest.sessions.file))
  earlyManifest.sessions.sha256 = createHash('sha256').update(readFileSync(lateSessions)).digest('hex')
  writeFileSync(join(backup, 'manifest.json'), `${JSON.stringify(earlyManifest)}\n`)
  const restoredPath = join(f.directory, 'restored.sqlite')
  if (mode === 'takeover') {
    for (const path of [f.databasePath, `${f.databasePath}.sessions.sqlite`, `${f.databasePath}.session-store.json`]) rmSync(path)
  }
  await runDatabaseCli(['restore', '--authority-database', f.databasePath, '--backup', backup, '--destination', restoredPath,
    ...(mode === 'routine' ? [] : ['--takeover', 'disaster-recovery', '--reason', '合成销毁恢复', '--executed-by', '运维甲',
      '--isolation-confirmation', 'SYN-832：演练源已移除、其他实例已停、唯一接管确认'])], {})
  const callsBefore = f.modelCalls()
  const restored = await f.open(restoredPath)
  const service = restored.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  let hisCalls = 0
  service.attachHttpDispatcher({ dispatch: async request => { hisCalls += 1; return restored.runtime.app.request(request) } })
  const signals = vi.spyOn(service.harness, 'signal')
  const get = async (id: string) => agentSessionDetailSchema.parse(await (await restored.runtime.app.request(`/api/agents/sessions/${id}`, { headers: restored.headers })).json())
  expect((await get(missing.session.sessionId)).session.recovery).toEqual({ status: 'unrecoverable', reason: 'reference-missing' })
  expect((await get(normal.session.sessionId)).session.recovery).toEqual({ status: 'ready', reason: null })
  for (const action of ['messages', 'retry', 'compact', 'reset', 'stop', 'fork', `ui-bridge/${uiRequestId}`]) {
    const response = await restored.runtime.app.request(`/api/agents/sessions/${missing.session.sessionId}/${action}`, {
      method: 'POST', headers: restored.headers,
      body: JSON.stringify(action === 'messages' ? { content: '继续' } : action.startsWith('ui-bridge/') ? { ok: true } : {}),
    })
    expect(response.status, await response.clone().text()).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'AGENT_SESSION_UNRECOVERABLE' } })
  }
  expect(hisCalls).toBe(0)
  expect(signals).not.toHaveBeenCalled()
  expect(f.modelCalls()).toBe(callsBefore)
  expect((await restored.runtime.app.request(`/api/agents/sessions/${normal.session.sessionId}/messages`, {
    method: 'POST', headers: restored.headers, body: JSON.stringify({ content: '正常继续' }),
  })).status).toBe(202)
  await vi.waitFor(() => expect(f.modelCalls()).toBe(callsBefore + 1))
  expect(hisCalls).toBe(0)
  await restored.runtime.close()
  const reopened = await f.open(restoredPath)
  const isolated = agentSessionDetailSchema.parse(await (await reopened.runtime.app.request(`/api/agents/sessions/${missing.session.sessionId}`, { headers: reopened.headers })).json())
  expect(isolated.session.recovery).toEqual({ status: 'unrecoverable', reason: 'reference-missing' })
  const fresh = await reopened.runtime.app.request('/api/agents/sessions', { method: 'POST', headers: reopened.headers,
    body: JSON.stringify({ title: '恢复后新会话' }) })
  expect(fresh.status).toBe(201)
  const freshDetail = agentSessionDetailSchema.parse(await fresh.json())
  expect(freshDetail).toMatchObject({
    session: { title: '恢复后新会话' }, messages: [], canRetryLatest: false,
  })
})

it('主库提交后响应丢失的收集意图，重启只查原回执补齐引用，不重新派发原命令', async () => {
  let stage = 0
  const f = await fixture(() => ++stage === 1 ? fauxAssistantMessage([fauxToolCall('agent_action_propose', {
    operationId: 'inbound.dead-letter.retry', input: { deadLetterId: 'synthetic-window-824' }, expectedVersions: {}, rationale: '验证提交窗口',
  })], { stopReason: 'toolUse' }) : fauxAssistantMessage([fauxText('合成回复')]))
  const first = await f.open()
  const service = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  let dispatches = 0
  service.attachHttpDispatcher({ dispatch: async request => {
    const response = await first.runtime.app.request(request)
    if (request.method === 'POST' && new URL(request.url).pathname === '/api/his/v1/agent-actions/proposals') {
      dispatches += 1
      expect(response.status).toBe(200)
      throw new Error('injected process interruption after main commit, before reference commit')
    }
    return response
  } })
  const created = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', {
    method: 'POST', headers: first.headers, body: JSON.stringify({ title: '跨库窗口' }),
  })).json())
  expect((await first.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
    method: 'POST', headers: first.headers, body: JSON.stringify({ content: '提出合成提议' }),
  })).status).toBe(202)
  await vi.waitFor(async () => {
    const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, { headers: first.headers })).json())
    expect(detail.session.status).toBe('idle')
    expect(dispatches).toBe(1)
  })
  const pending = await service.harness.snapshot(ClinMeshSessionMetaDoc, created.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(pending?.referenceEvidence?.intents).toHaveLength(1)
  await first.runtime.close()
  const second = await f.open()
  const recovered = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, { headers: second.headers })).json())
  expect(recovered.session.recovery).toEqual({ status: 'ready', reason: null })
  const reopened = second.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopened instanceof AgentSessionService)) throw new Error('Expected session service')
  const meta = await reopened.harness.snapshot(ClinMeshSessionMetaDoc, created.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(meta?.referenceEvidence?.intents).toEqual([])
  expect(meta?.referenceEvidence?.references).toHaveLength(1)
  const list = agentActionListResponseSchema.parse(await (await second.runtime.app.request('/api/his/v1/agent-actions/proposals', { headers: second.headers })).json())
  expect(list.items).toHaveLength(1)
  expect(dispatches).toBe(1)
})

it.each(['missing', 'wrong', 'both-missing'] as const)('提出和读取临床变更及患者代理恢复，反向索引 %s 后持续隔离且不替换历史', async damage => {
  let caseId = ''
  let stage = 0
  const f = await fixture(() => {
    stage += 1
    if (stage === 1) return fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0, turnId: 'turn-824',
      proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.chiefComplaint', operation: 'set', value: '合成主诉' }] }],
    })], { stopReason: 'toolUse' })
    if (stage === 2) return fauxAssistantMessage([fauxToolCall('clinical_changeset_read', { subjectKind: 'outpatient', subjectId: caseId })], { stopReason: 'toolUse' })
    return fauxAssistantMessage([fauxText('合成回复')])
  }, true)
  const first = await f.open()
  const createdDoctor = await first.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST', headers: { ...first.headers, 'idempotency-key': 'create-doctor-824' },
    body: JSON.stringify({ input: { email: 'doctor824@example.test', displayName: '合成医生',
      roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: f.initialized.hospitalOrganizationId }] } }),
  })
  expect(createdDoctor.status, await createdDoctor.clone().text()).toBe(200)
  const doctor = createStaffAccountResponseSchema.parse(await createdDoctor.json()).data
  expect((await first.runtime.app.request('/api/auth/staff-activation/complete', { method: 'POST', headers: first.headers,
    body: JSON.stringify({ activationCode: doctor.activationCode, password: 'Synthetic-Doctor-824!' }) })).status).toBe(200)
  const signedIn = await first.runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: first.headers,
    body: JSON.stringify({ email: 'doctor824@example.test', password: 'Synthetic-Doctor-824!' }) })
  expect(signedIn.status).toBe(200)
  const headers = { ...first.headers, cookie: signedIn.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
    'X-ClinMesh-Practitioner-Role': doctor.roles[0]!.practitionerRoleId }
  const scope = { workspaceId: f.initialized.workspaceId, epoch: f.initialized.epoch }
  first.runtime.fhir.forModule('outpatient').create(scope, { resourceType: 'Patient', id: 'patient-824', active: true,
    name: [{ text: '合成患者' }], gender: 'female', birthDate: '1984-01-01' })
  const intakeResponse = await first.runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', { method: 'POST',
    headers: { ...headers, 'idempotency-key': 'intake-patient-824' }, body: JSON.stringify({ expectedVersions: { 'Patient/patient-824': '1' },
      input: { departmentId: f.initialized.hospitalOrganizationId, locationId: doctor.roles[0]!.locationId, patientId: 'patient-824', initialStatus: 'first-visit' } }),
  })
  expect(intakeResponse.status, await intakeResponse.clone().text()).toBe(200)
  const intake = directIntakeResponseSchema.parse(await intakeResponse.json()).data
  caseId = intake.caseId
  const created = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', { method: 'POST', headers,
    body: JSON.stringify({ title: '变更引用', encounterId: intake.encounterId, caseId, patientId: 'patient-824', patientName: '合成患者' }),
  })).json())
  expect((await first.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, { method: 'POST', headers,
    body: JSON.stringify({ content: '提出合成主诉' }) })).status).toBe(202)
  await vi.waitFor(async () => {
    const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, { headers })).json())
    expect(detail.session.status).toBe('idle')
    expect(detail.messages.length).toBeGreaterThan(2)
    expect(detail.messages.flatMap(message => message.blocks).filter(block => block.type === 'tool-call' && block.isError), JSON.stringify(detail.messages)).toEqual([])
  })
  const changeset = readClinicalChangesetResponseSchema.parse(await (await first.runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers })).json()).changeset!
  const service = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  const meta = await service.harness.snapshot(ClinMeshSessionMetaDoc, created.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(meta?.referenceEvidence?.references).toEqual(expect.arrayContaining([
    { ...scope, kind: 'changeset', changesetId: changeset.changesetId, patientId: 'patient-824', subjectKind: 'outpatient', subjectId: caseId },
    { ...scope, kind: 'changeset-group', changesetId: changeset.changesetId, groupId: changeset.groups[0]!.groupId,
      patientId: 'patient-824', subjectKind: 'outpatient', subjectId: caseId },
  ]))
  const patient = await service.ensurePatientAgentConversation({ ...scope, encounterId: intake.encounterId, caseId, patientId: 'patient-824' })
  const patientMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, patient.conversation.id, BACKGROUND_CONTEXT)
  expect(patientMeta?.referenceEvidence?.references).toEqual(meta?.referenceEvidence?.references)
  const empty = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', { method: 'POST', headers,
    body: JSON.stringify({ title: '受信界面上下文', caseId, encounterId: intake.encounterId, patientId: 'patient-824', patientName: '合成患者' }),
  })).json())
  const emptyParentMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, empty.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(emptyParentMeta?.referenceEvidence?.references).toEqual(meta?.referenceEvidence?.references)
  first.runtime.database.driver.prepare("UPDATE clinical_changeset SET status='closed', rev=rev+1, closed_reason='encounter-completed', closed_at=updated_at WHERE changeset_id=?").run(changeset.changesetId)
  const emptyFork = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${empty.session.sessionId}/fork`, { method: 'POST', headers, body: '{}' })).json())
  const emptyForkMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, emptyFork.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(emptyForkMeta?.referenceEvidence?.references).toEqual(meta?.referenceEvidence?.references)
  const beforeInterruptedFork = await service.harness.snapshot(ClinMeshSessionIndexDoc, BACKGROUND_CONTEXT)
  const createConversation = service.harness.createConversation.bind(service.harness)
  const interruption = vi.spyOn(service.harness, 'createConversation').mockImplementationOnce(async (...args) => {
    await createConversation(...args)
    throw new Error('injected interruption after conversation creation commit')
  })
  const interruptedFork = await first.runtime.app.request(`/api/agents/sessions/${empty.session.sessionId}/fork`, {
    method: 'POST', headers, body: '{}',
  })
  interruption.mockRestore()
  expect(interruptedFork.status).toBe(500)
  const afterInterruptedFork = await service.harness.snapshot(ClinMeshSessionIndexDoc, BACKGROUND_CONTEXT)
  const interruptedEntries = Object.values(afterInterruptedFork!.bySessionId).filter(item => beforeInterruptedFork!.bySessionId[item.sessionId] === undefined)
  expect(interruptedEntries).toHaveLength(1)
  const interruptedEntry = interruptedEntries[0]!
  const interruptedMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, interruptedEntry.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(interruptedMeta?.referenceEvidence).toEqual(emptyParentMeta?.referenceEvidence)
  await first.runtime.close()
  const second = await f.open()
  const reopened = second.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopened instanceof AgentSessionService)) throw new Error('Expected session service')
  // 历史委托登录不被当作 pi 对话；登录仍存在，原医生可按原权限读取。
  const detailResponse = await second.runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, { headers })
  expect(detailResponse.status).toBe(200)
  expect(agentSessionDetailSchema.parse(await detailResponse.json()).session.recovery).toEqual({ status: 'ready', reason: null })
  const interruptedDetail = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${interruptedEntry.sessionId}`, { headers })).json())
  expect(interruptedDetail.session.recovery).toEqual({ status: 'ready', reason: null })
  const persistedForkMeta = await reopened.harness.snapshot(ClinMeshSessionMetaDoc, interruptedEntry.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(persistedForkMeta?.referenceEvidence).toEqual(emptyParentMeta?.referenceEvidence)
  await expect(reopened.ensurePatientAgentConversation({ ...scope, encounterId: intake.encounterId, caseId, patientId: 'patient-824' })).resolves.toMatchObject({ sessionId: patient.sessionId })
  const encounterKey = `${scope.workspaceId}::${scope.epoch}::${intake.encounterId}`
  const originalIndex = await reopened.harness.snapshot(ClinMeshSessionIndexDoc, BACKGROUND_CONTEXT)
  expect(originalIndex?.patientByEncounterKey[encounterKey]).toBe(patient.sessionId)
  await reopened.harness.commit(async tx => {
    const index = await tx.doc(ClinMeshSessionIndexDoc)
    if (damage === 'wrong') index.patientByEncounterKey[encounterKey] = created.session.sessionId
    else delete index.patientByEncounterKey[encounterKey]
    if (damage === 'both-missing') delete index.bySessionId[patient.sessionId]
  }, BACKGROUND_CONTEXT)
  await second.runtime.close()
  const callsBefore = f.modelCalls()
  for (let restart = 0; restart < 2; restart += 1) {
    const current = await f.open()
    const currentService = current.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
    if (!(currentService instanceof AgentSessionService)) throw new Error('Expected session service')
    const before = await currentService.sqliteAdapter.all('SELECT * FROM pi_conversations ORDER BY id')
    const checks = await currentService.harness.snapshot(SessionRecoveryChecksDoc, BACKGROUND_CONTEXT)
    expect(checks?.byConversationId[String(patient.conversation.id)]).toEqual({ status: 'unrecoverable', reason: damage === 'both-missing' ? 'invalid-metadata' : 'binding-mismatch' })
    const beforeIndex = await currentService.harness.snapshot(ClinMeshSessionIndexDoc, BACKGROUND_CONTEXT)
    await expect(currentService.ensurePatientAgentConversation({ ...scope, encounterId: intake.encounterId, caseId, patientId: 'patient-824' }))
      .rejects.toMatchObject({ code: 'AGENT_SESSION_UNRECOVERABLE' })
    expect(await currentService.sqliteAdapter.all('SELECT * FROM pi_conversations ORDER BY id')).toEqual(before)
    const index = await currentService.harness.snapshot(ClinMeshSessionIndexDoc, BACKGROUND_CONTEXT)
    expect(index).toEqual(beforeIndex)
    expect(await currentService.harness.snapshot(ClinMeshSessionMetaDoc, patient.conversation.id, BACKGROUND_CONTEXT)).toEqual(patientMeta)
    expect(f.modelCalls()).toBe(callsBefore)
    await currentService.harness.commit(async tx => {
      const restoredIndex = await tx.doc(ClinMeshSessionIndexDoc)
      restoredIndex.patientByEncounterKey[encounterKey] = patient.sessionId
      restoredIndex.bySessionId[patient.sessionId] = originalIndex!.bySessionId[patient.sessionId]!
    }, BACKGROUND_CONTEXT)
    await current.runtime.close()
  }
})

it('非法及旧元数据、错复合键、错岗位绑定与无法证明的意图分别隔离，登录过期不冒充临床对象缺失', async () => {
  let stage = 0
  const f = await fixture(() => ++stage === 1 ? fauxAssistantMessage([fauxToolCall('agent_action_propose', {
    operationId: 'inbound.dead-letter.retry', input: { deadLetterId: 'synthetic-meta-824' }, expectedVersions: {}, rationale: '合成元数据核查',
  })], { stopReason: 'toolUse' }) : fauxAssistantMessage([fauxText('合成回复')]))
  const first = await f.open()
  const service = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  async function create(title: string) {
    return agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', { method: 'POST', headers: first.headers, body: JSON.stringify({ title }) })).json())
  }
  const base = await create('原始提议')
  expect((await first.runtime.app.request(`/api/agents/sessions/${base.session.sessionId}/messages`, { method: 'POST', headers: first.headers,
    body: JSON.stringify({ content: '合成提议' }) })).status).toBe(202)
  await vi.waitFor(async () => {
    const meta = await service.harness.snapshot(ClinMeshSessionMetaDoc, base.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
    expect(meta?.referenceEvidence?.references).toHaveLength(1)
  })
  const baseMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, base.session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  const scenarios: Array<{ title: string; reason: string; change: (meta: { referenceEvidence?: ReferenceEvidence; organizationId?: string | null }) => void }> = [
    { title: '旧元数据', reason: 'legacy-metadata', change: meta => { delete meta.referenceEvidence } },
    { title: '非法版本', reason: 'invalid-metadata', change: meta => { Object.assign(meta.referenceEvidence!, { version: 99 }) } },
    { title: '错工作区', reason: 'reference-mismatch', change: meta => { meta.referenceEvidence!.references[0]!.workspaceId = 'other-workspace' } },
    { title: '错 Epoch', reason: 'reference-mismatch', change: meta => { meta.referenceEvidence!.references[0]!.epoch = 'other-epoch' } },
    { title: '患者不符', reason: 'reference-mismatch', change: meta => { meta.referenceEvidence!.references[0]!.patientId = 'other-patient' } },
    { title: '错机构绑定', reason: 'binding-mismatch', change: meta => { meta.organizationId = 'missing-organization' } },
    { title: '未决读取', reason: 'unresolved-intent', change: meta => { meta.referenceEvidence!.intents.push({ id: 'unresolved-read', operationId: 'agent-action.list', receipt: null }) } },
  ]
  const sessions: Array<{ id: string; reason: string }> = []
  for (const scenario of scenarios) {
    const created = await create(scenario.title)
    await service.harness.commit(async tx => {
      const meta = await tx.doc(ClinMeshSessionMetaDoc, created.session.conversationId as ConversationId)
      meta.referenceEvidence = structuredClone(baseMeta!.referenceEvidence!)
      scenario.change(meta)
    }, BACKGROUND_CONTEXT)
    sessions.push({ id: created.session.sessionId, reason: scenario.reason })
  }
  first.runtime.database.driver.prepare('UPDATE session SET expires_at=0 WHERE id=?').run(baseMeta!.delegatedSessionId)
  const calls = f.modelCalls()
  await first.runtime.close()
  const second = await f.open()
  for (const session of sessions) {
    const detail = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${session.id}`, { headers: second.headers })).json())
    expect(detail.session.recovery, session.id).toEqual({ status: 'unrecoverable', reason: session.reason })
    expect(detail.canRetryLatest).toBe(false)
    const response = await second.runtime.app.request(`/api/agents/sessions/${session.id}/retry`, { method: 'POST', headers: second.headers, body: '{}' })
    expect(response.status).toBe(409)
  }
  const valid = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${base.session.sessionId}`, { headers: second.headers })).json())
  expect(valid.session.recovery).toEqual({ status: 'ready', reason: null })
  expect(f.modelCalls()).toBe(calls)
})

it('恢复读取边界完整校验元数据，非法消费字段不得放行且修回后仍持久隔离', async () => {
  const f = await fixture()
  const first = await f.open()
  const service = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  const invalidFields: Record<string, unknown> = {
    customInstructions: 123, autoCompact: 'invalid', presentationEnabled: 'invalid',
    createdAt: 123, updatedAt: null, patientName: 123, forkedFromSessionId: 123, forkedFromEntryId: 'invalid',
  }
  const sessions = []
  for (const [field, value] of Object.entries(invalidFields)) {
    const created = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: first.headers, body: JSON.stringify({ title: `非法字段 ${field}` }),
    })).json())
    const id = created.session.conversationId as ConversationId
    const originalMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, id, BACKGROUND_CONTEXT)
    await service.harness.commit(async tx => { Object.assign(await tx.doc(ClinMeshSessionMetaDoc, id), { [field]: value }) }, BACKGROUND_CONTEXT)
    sessions.push({ ...created.session, originalMeta })
  }
  await first.runtime.close()
  const callsBefore = f.modelCalls()
  const second = await f.open()
  const reopened = second.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopened instanceof AgentSessionService)) throw new Error('Expected session service')
  const checks = await reopened.harness.snapshot(SessionRecoveryChecksDoc, BACKGROUND_CONTEXT)
  for (const session of sessions) {
    expect(checks?.byConversationId[String(session.conversationId)], session.title).toEqual({ status: 'unrecoverable', reason: 'invalid-metadata' })
    const historyResponse = await second.runtime.app.request(`/api/agents/sessions/${session.sessionId}`, { headers: second.headers })
    expect(historyResponse.status).toBe(200)
    const history = agentSessionDetailSchema.parse(await historyResponse.json())
    expect(history.session.recovery).toEqual({ status: 'unrecoverable', reason: 'invalid-metadata' })
    const response = await second.runtime.app.request(`/api/agents/sessions/${session.sessionId}/messages`, {
      method: 'POST', headers: second.headers, body: JSON.stringify({ content: '禁止继续' }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'AGENT_SESSION_UNRECOVERABLE' } })
    await reopened.harness.commit(async tx => {
      Object.assign(await tx.doc(ClinMeshSessionMetaDoc, session.conversationId as ConversationId), session.originalMeta)
    }, BACKGROUND_CONTEXT)
  }
  await second.runtime.close()
  const third = await f.open()
  for (const session of sessions) {
    const detail = agentSessionDetailSchema.parse(await (await third.runtime.app.request(`/api/agents/sessions/${session.sessionId}`, { headers: third.headers })).json())
    expect(detail.session.recovery).toEqual({ status: 'unrecoverable', reason: 'invalid-metadata' })
    expect(detail.canRetryLatest).toBe(false)
  }
  expect(f.modelCalls()).toBe(callsBefore)
})

it('非法标题隔离后使用安全投影检索，正常会话及历史仍可读取且原文档不变', async () => {
  const f = await fixture()
  const first = await f.open()
  const created = []
  for (const title of ['正常检索目标', '非法标题']) {
    const response = await first.runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: first.headers, body: JSON.stringify({ title }),
    })
    expect(response.status).toBe(201)
    created.push(agentSessionDetailSchema.parse(await response.json()))
  }
  const [normal, invalid] = created
  const service = first.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  const invalidId = invalid!.session.conversationId as ConversationId
  await service.harness.commit(async tx => {
    Object.assign(await tx.doc(ClinMeshSessionMetaDoc, invalidId), { title: 123 })
  }, BACKGROUND_CONTEXT)
  const originalMeta = await service.harness.snapshot(ClinMeshSessionMetaDoc, invalidId, BACKGROUND_CONTEXT)
  await first.runtime.close()
  const second = await f.open()
  const reopened = second.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(reopened instanceof AgentSessionService)) throw new Error('Expected session service')
  for (const [query, expected] of [['检索目标', normal!.session.sessionId], ['历史对话', invalid!.session.sessionId]]) {
    const response = await second.runtime.app.request(`/api/agents/sessions/search?q=${encodeURIComponent(query!)}`, { headers: second.headers })
    expect(response.status).toBe(200)
    const result = searchAgentSessionsResponseSchema.parse(await response.json())
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]).toMatchObject({ session: { sessionId: expected }, matchedIn: 'title', snippet: query === '历史对话' ? '历史对话' : normal!.session.title })
  }
  const historyResponse = await second.runtime.app.request(`/api/agents/sessions/${invalid!.session.sessionId}`, { headers: second.headers })
  expect(historyResponse.status).toBe(200)
  expect(agentSessionDetailSchema.parse(await historyResponse.json()).session).toMatchObject({
    title: '历史对话', recovery: { status: 'unrecoverable', reason: 'invalid-metadata' },
  })
  expect(await reopened.harness.snapshot(ClinMeshSessionMetaDoc, invalidId, BACKGROUND_CONTEXT)).toEqual(originalMeta)
  expect(f.modelCalls()).toBe(0)
})

it('真实进程在主库提交与引用登记之间被终止后，仅凭原回执完成核查且不重发命令', async () => {
  const f = await fixture()
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/w5-9b-crash-child.ts', import.meta.url)),
    f.databasePath, f.initialized.admin.practitionerRoleId], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let diagnostics = ''
  child.stderr?.on('data', chunk => { diagnostics += String(chunk) })
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
  let session: { sessionId: string; conversationId: number }
  try {
    session = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Crash fixture did not reach commit barrier: ${diagnostics}`)), 25000)
      child.once('message', message => {
        clearTimeout(timer)
        const parsed = z.object({ sessionId: z.string().min(1), conversationId: z.number().int().positive() }).safeParse(message)
        if (parsed.success) resolve(parsed.data)
        else reject(parsed.error)
      })
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Crash fixture exited before barrier: ${diagnostics}`)) })
    })
    expect(child.kill('SIGKILL')).toBe(true)
    await exited
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
  const restored = await f.open()
  const service = restored.runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions
  if (!(service instanceof AgentSessionService)) throw new Error('Expected session service')
  const detail = agentSessionDetailSchema.parse(await (await restored.runtime.app.request(`/api/agents/sessions/${session.sessionId}`, { headers: restored.headers })).json())
  expect(detail.session.recovery).toEqual({ status: 'ready', reason: null })
  const meta = await service.harness.snapshot(ClinMeshSessionMetaDoc, session.conversationId as ConversationId, BACKGROUND_CONTEXT)
  expect(meta?.referenceEvidence?.intents).toEqual([])
  expect(meta?.referenceEvidence?.references).toHaveLength(1)
  const list = agentActionListResponseSchema.parse(await (await restored.runtime.app.request('/api/his/v1/agent-actions/proposals', { headers: restored.headers })).json())
  expect(list.items).toHaveLength(1)
  expect(restored.runtime.database.driver.prepare("SELECT COUNT(*) AS count FROM command_receipt WHERE operation='agent-action.propose'").get()).toEqual({ count: 1 })
}, 40000)
