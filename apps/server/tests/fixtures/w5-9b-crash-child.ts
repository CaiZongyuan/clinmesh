import { dirname } from 'node:path'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { agentSessionDetailSchema, LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { getPresetDefaultEnabledModuleIds } from '../../src/kernel/module-catalog.ts'
import { AGENT_RUNTIME_PORT } from '../../src/modules/agent-runtime/index.ts'
import { createClinMeshRuntime } from '../../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './test-runtime.ts'

const databasePath = process.argv[2]
const roleId = process.argv[3]
if (databasePath === undefined || roleId === undefined) throw new Error('Missing crash fixture arguments')
let stage = 0
const runtime = await createClinMeshRuntime({
  assembly: { preset: 'p-01', enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'agent-runtime'] },
  authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-824-at-least-32',
  cursorSecret: 'synthetic-cursor-secret-824-at-least-32', databasePath, migrationMode: 'verify',
  dataGovernance: { runtimeDataDir: dirname(databasePath), syncOnBoot: false },
  passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true, trustedOrigins: ['http://localhost'],
  mockTokensPerSecond: 100000,
  mockResponder: () => ++stage === 1 ? fauxAssistantMessage([fauxToolCall('agent_action_propose', {
    operationId: 'inbound.dead-letter.retry', input: { deadLetterId: 'synthetic-process-crash-824' },
    expectedVersions: {}, rationale: '合成进程崩溃窗口',
  })], { stopReason: 'toolUse' }) : fauxAssistantMessage([fauxText('合成回复')]),
})
const login = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST',
  headers: { origin: 'http://localhost', 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'recovery@example.test', password: 'Synthetic-Password-824!' }) })
if (login.status !== 200) throw new Error(`Crash fixture login failed: ${login.status}`)
const headers = { cookie: login.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
  origin: 'http://localhost', 'content-type': 'application/json', 'X-ClinMesh-Practitioner-Role': roleId,
  [LLM_RUNTIME_HEADERS.mode]: 'mock' }
const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
  method: 'POST', headers, body: JSON.stringify({ title: '真实进程中断' }),
})).json())
runtime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT).agentSessions.attachHttpDispatcher({ dispatch: async request => {
  const response = await runtime.app.request(request)
  if (request.method === 'POST' && new URL(request.url).pathname === '/api/his/v1/agent-actions/proposals') {
    if (response.status !== 200) throw new Error(`Crash fixture proposal failed: ${response.status}`)
    process.send?.({ sessionId: created.session.sessionId, conversationId: created.session.conversationId })
    await new Promise<void>(() => {})
  }
  return response
} })
const sent = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
  method: 'POST', headers, body: JSON.stringify({ content: '执行合成提议' }),
})
if (sent.status !== 202) throw new Error(`Crash fixture send failed: ${sent.status}`)
