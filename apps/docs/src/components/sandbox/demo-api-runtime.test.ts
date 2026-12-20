import { agentCapabilitiesManifestSchema } from '@clinmesh/contracts/agent-capabilities'
import {
  agentExecutionPolicyResponseSchema,
  agentSessionDetailSchema,
  agentSessionSseEventSchema,
  clinicalEntitiesResponseSchema,
  listAgentDevReflectionsResponseSchema,
  listAgentSessionsResponseSchema,
  listClinicianMemoryResponseSchema,
  llmProviderCatalogResponseSchema,
  llmProviderStatusResponseSchema,
  sessionContextResponseSchema,
  type AgentSessionSseEvent,
} from '@clinmesh/contracts/agent-sessions'
import {
  getArtifactDetailResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
} from '@clinmesh/contracts/artifacts'
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import {
  PRACTITIONER_ROLE_HEADER,
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  patientSearchSchema,
  scenarioStateSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { openArtifactStatusResponseSchema } from '@clinmesh/contracts/open-artifact'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
import { voiceConfigResponseSchema } from '@clinmesh/contracts/voice'
import { afterEach, describe, expect, it } from 'vitest'
import { FORBIDDEN_OUTPUT_PATTERNS } from '../../../public-manifest.ts'
import {
  SANDBOX_BRIEF_ARTIFACT_ID,
  SANDBOX_PRIMARY_SESSION_ID,
  createDemoApiRuntime,
  type DemoApiRuntime,
} from './demo-api-runtime.ts'
import { createSandboxMemoryHistory } from './sandbox-history.ts'
import { SANDBOX_ALLOWED_ROUTES, sanitizeSandboxRoute } from './sandbox-protocol.ts'

async function fetchJson(runtime: DemoApiRuntime, path: string, init?: RequestInit): Promise<unknown> {
  const res = await runtime.handleFetch(path, init)
  expect(res, `Expected runtime to handle ${path}`).not.toBeNull()
  expect(res!.status, `Expected HTTP 2xx for ${path}`).toBeLessThan(300)
  return res!.json()
}

describe('sandbox demo-api-runtime contract & compliance verification', () => {
  let runtime: DemoApiRuntime | null = null

  afterEach(() => {
    runtime?.dispose()
    runtime = null
  })

  it('validates all primary GET endpoints against strict @clinmesh/contracts Zod schemas with zero forbidden leaks', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })

    // Non-API URLs pass through untouched
    expect(await runtime.handleFetch('/clinmesh/assets/app.js')).toBeNull()

    const payloads = [
      sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context')),
      agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities')),
      agentExecutionPolicyResponseSchema.parse(await fetchJson(runtime, '/api/agents/execution-policy')),
      llmProviderStatusResponseSchema.parse(await fetchJson(runtime, '/api/agents/providers/status')),
      llmProviderCatalogResponseSchema.parse(await fetchJson(runtime, '/api/agents/providers/catalog')),
      listAgentSessionsResponseSchema.parse(await fetchJson(runtime, '/api/agents/sessions')),
      agentSessionDetailSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}`)),
      sessionContextResponseSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/context`)),
      clinicalEntitiesResponseSchema.parse(await fetchJson(runtime, `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/clinical-entities`)),
      listArtifactsResponseSchema.parse(await fetchJson(runtime, '/api/artifacts')),
      getArtifactDetailResponseSchema.parse(await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}`)),
      listArtifactVersionsResponseSchema.parse(await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions`)),
      openArtifactStatusResponseSchema.parse(await fetchJson(runtime, '/api/open-artifact/status')),
      listClinicianMemoryResponseSchema.parse(await fetchJson(runtime, '/api/agents/memory')),
      listAgentDevReflectionsResponseSchema.parse(await fetchJson(runtime, '/api/agents/dev-reflections')),
      voiceConfigResponseSchema.parse(await fetchJson(runtime, '/api/voice/config')),
      scenarioStateSchema.parse(await fetchJson(runtime, '/api/sim/v1/scenario-runs/current')),
      doctorQueueSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/queue?view=active')),
      doctorCompletedCaseListSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/completed-cases')),
      doctorCaseDetailSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001')),
      clinicalCatalogSchema.parse(await fetchJson(runtime, '/api/his/v1/catalogs/clinical')),
      encounterCompletionPreviewSchema.parse(await fetchJson(runtime, '/api/his/v1/encounters/enc-landing-001/completion')),
      clinicalScoreBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/clinical-scores')),
      orderSetDraftBundleSchema.parse(await fetchJson(runtime, '/api/his/v1/doctor/cases/case-landing-001/order-set-drafts')),
      patientSearchSchema.parse(await fetchJson(runtime, '/api/his/v1/patients')),
    ]

    const serialized = JSON.stringify(payloads)
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      expect(rule.pattern.test(serialized), `Forbidden pattern matched: ${rule.label}`).toBe(false)
    }

    const capabilities = agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities'))
    expect(capabilities.codeExecutionEnabled).toBe(false)
    expect(capabilities.events.flatMap(ev => ev.tools)).not.toContain('codemode')

    const nonAdminPatch = await runtime.handleFetch('/api/agents/execution-policy', {
      method: 'PATCH',
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(nonAdminPatch?.status).toBe(403)

    // Switch to administrator role to test strict Zod validation & policy toggle
    const session = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    const adminRole = session.availableRoles.find(role => role.code === 'administrator')
    if (adminRole !== undefined) {
      await fetchJson(runtime, '/api/auth/role', {
        method: 'POST',
        body: JSON.stringify({ practitionerRoleId: adminRole.id }),
      })
      const invalidExtraField = await runtime.handleFetch('/api/agents/execution-policy', {
        method: 'PATCH',
        body: JSON.stringify({ codeExecutionEnabled: true, unexpected: 'x' }),
      })
      expect(invalidExtraField?.status).toBe(400)

      const enabledPolicy = agentExecutionPolicyResponseSchema.parse(await fetchJson(
        runtime,
        '/api/agents/execution-policy',
        {
          method: 'PATCH',
          body: JSON.stringify({ codeExecutionEnabled: true }),
        },
      ))
      expect(enabledPolicy.policy.codeExecutionEnabled).toBe(true)

      const enabledCaps = agentCapabilitiesManifestSchema.parse(await fetchJson(runtime, '/api/agents/capabilities'))
      expect(enabledCaps.codeExecutionEnabled).toBe(true)
    }
  })

  it('streams interactive messages, triggers high-risk approval, approves cleanly, and supports mid-turn stop', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    const events: AgentSessionSseEvent[] = []
    const unsub = runtime.subscribeSession(SANDBOX_PRIMARY_SESSION_ID, ev => {
      events.push(agentSessionSseEventSchema.parse(ev))
    })

    // 1. Send prescription request -> pauses with pending approval
    const started = agentSessionDetailSchema.parse(await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: '请为林建国开立双抗处方并提交审批' }),
      },
    ))
    expect(started.session.status).toBe('running')

    await new Promise(resolve => setTimeout(resolve, 40))
    const seqs = events
      .filter((ev): ev is Extract<AgentSessionSseEvent, { seq: number }> => 'seq' in ev)
      .map(ev => ev.seq)
    expect(seqs.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!)
    }
    const latestSnap = events[events.length - 1]
    expect(latestSnap?.type).toBe('snapshot')
    const approvalId = latestSnap?.type === 'snapshot' ? latestSnap.detail.pendingApprovals?.[0]?.approvalId : undefined
    expect(approvalId).toBeTruthy()

    // 2. Approve pending clinical order
    const approved = agentSessionDetailSchema.parse(await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/approvals/${approvalId}`,
      {
        method: 'POST',
        body: JSON.stringify({ approved: true }),
      },
    ))
    expect(approved.session.status).toBe('idle')
    expect(approved.pendingApprovals).toHaveLength(0)
    expect(JSON.stringify(approved.messages[approved.messages.length - 1])).toContain('医生已原位批准')

    // 3. Start another turn and interrupt it immediately via /stop
    await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: 'hi' }),
      },
    )
    const stopped = agentSessionDetailSchema.parse(await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/stop`,
      { method: 'POST' },
    ))
    expect(stopped.session.status).toBe('idle')
    expect(JSON.stringify(stopped.messages[stopped.messages.length - 1])).toContain('[已中断]: 用户中断')

    unsub()
  })

  it('tracks in-memory navigation cleanly via createSandboxMemoryHistory', () => {
    const history = createSandboxMemoryHistory(['/chat'])
    const observed: string[] = []
    const unsub = history.subscribe(({ location }) => observed.push(location.pathname))

    expect(history.location.pathname).toBe('/chat')
    history.push('/consultation')
    expect(history.location.pathname).toBe('/consultation')
    expect(history.canGoBack()).toBe(true)
    history.back()
    expect(history.location.pathname).toBe('/chat')
    expect(observed).toStrictEqual(['/consultation', '/chat'])

    unsub()
    history.destroy()
  })

  it('paginates /api/artifacts/:id/versions with limit, cursor, offset, total, and nextCursor (#640)', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    // Trigger an artifact update turn so SANDBOX_BRIEF_ARTIFACT_ID has 2 versions (v2 + v1)
    await fetchJson(
      runtime,
      `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: '请更新 GRACE 评分简报' }),
      },
    )
    await new Promise(resolve => setTimeout(resolve, 60))

    const full = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions`),
    )
    expect(full.total).toBe(2)
    expect(full.versions).toHaveLength(2)
    expect(full.nextCursor).toBeNull()

    const page1 = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions?limit=1`),
    )
    expect(page1.versions).toHaveLength(1)
    expect(page1.versions[0]?.revision).toBe(2)
    expect(page1.total).toBe(2)
    expect(page1.nextCursor).toBe('rev:2')

    const page2 = listArtifactVersionsResponseSchema.parse(
      await fetchJson(runtime, `/api/artifacts/${SANDBOX_BRIEF_ARTIFACT_ID}/versions?limit=1&cursor=${page1.nextCursor}`),
    )
    expect(page2.versions).toHaveLength(1)
    expect(page2.versions[0]?.revision).toBe(1)
    expect(page2.total).toBe(2)
    expect(page2.nextCursor).toBeNull()
  })

  it('strictly enforces SANDBOX_ALLOWED_ROUTES whitelist in sanitizeSandboxRoute and rejects traversal/illegal routes (#640)', () => {
    for (const allowed of SANDBOX_ALLOWED_ROUTES) {
      expect(sanitizeSandboxRoute(allowed)).toBe(allowed)
      expect(sanitizeSandboxRoute(`${allowed}/`)).toBe(allowed)
      expect(sanitizeSandboxRoute(`  ${allowed}///  `)).toBe(allowed)
    }

    const rejected = [
      null,
      undefined,
      '',
      '   ',
      '/',
      '/admin',
      '/settings/secret',
      '//evil.example/chat',
      '/chat/../admin',
      '/settings/%2e%2e/admin',
      '/chat?foo=bar',
      '/chat#hash',
      '/chat\\evil',
      'javascript:alert(1)',
      'https://example.com/chat',
    ]
    for (const bad of rejected) {
      expect(sanitizeSandboxRoute(bad), `Expected fallback to /chat for ${String(bad)}`).toBe('/chat')
    }
  })

  it('uses the request-level practitioner role header when creating a new agent session', async () => {
    runtime = createDemoApiRuntime({ stepDelayMs: 5 })
    const initialSession = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    const triageRole = initialSession.availableRoles.find(role => role.code === 'triage-nurse')
    expect(triageRole).toBeDefined()
    expect(initialSession.actor.roleCode).toBe('outpatient-doctor')

    const created = agentSessionDetailSchema.parse(await fetchJson(runtime, '/api/agents/sessions', {
      method: 'POST',
      headers: {
        [PRACTITIONER_ROLE_HEADER]: triageRole!.id,
      },
      body: JSON.stringify({ title: '请求级分诊护士会话' }),
    }))
    expect(created.session.scope.roleCode).toBe('triage-nurse')

    // 未携带角色头的默认会话仍保持原岗位
    const afterSession = sessionContextSchema.parse(await fetchJson(runtime, '/api/auth/context'))
    expect(afterSession.actor.roleCode).toBe('outpatient-doctor')
  })
})
