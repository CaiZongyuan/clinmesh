import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import {
  artifactMutationResponseSchema,
  getArtifactDetailResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
  WIDGET_RUNTIME_VERSION,
} from '@clinmesh/contracts/artifacts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  persona,
  signIn,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'

const origin = 'http://localhost'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const personaProvider: JsonChatCompletionsProvider = {
  async completeJson(input) {
    if (input.model === 'synthetic-consultation') {
      return { content: JSON.stringify({ reply: '这两天有点胸闷气短。' }), model: 'synthetic-consultation' }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

const mockHeaders = (cookie: string, reqOrigin = origin) => ({
  cookie,
  origin: reqOrigin,
  'content-type': 'application/json',
  [LLM_RUNTIME_HEADERS.mode]: 'mock',
  [LLM_RUNTIME_HEADERS.provider]: 'mock',
  [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock',
})

async function createRuntime(mockResponder?: CustomMockResponder) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-artifact-svc-'))
  directories.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    patientPersonaModel: 'synthetic-persona',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    ...(mockResponder ? { mockResponder } : {}),
    mockTokensPerSecond: 100_000,
    outboxRetryDelayMs: 0,
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  runtimes.push(runtime)
  return runtime
}

async function waitForIdle(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  predicate?: (detail: ReturnType<typeof agentSessionDetailSchema.parse>) => boolean,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running' && (predicate === undefined || predicate(detail))) {
      return detail
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
}

describe('ArtifactService dual-role access, cross-role widget promotion, and version pagination (#640)', () => {
  it('allows dual-role doctors to list, read, restore, promote across outpatient/inpatient sessions and follow up with focusedArtifact while preserving cross-account 403 isolation', async () => {
    let phase: 'create' | 'widget' | 'read-promoted' | 'focused' = 'create'
    let focusedTargetArtifactId = ''
    let promotedArtifactId = ''
    let promotedVersionId = ''
    let createCalls = 0
    let widgetCalls = 0
    let readPromotedCalls = 0

    const runtime = await createRuntime((context) => {
      if (phase === 'create') {
        createCalls += 1
        if (createCalls === 1) {
          return fauxAssistantMessage([
            fauxToolCall('create_artifact', {
              kind: 'markdown',
              title: '门诊鉴别诊断要点',
              content: '## v1 鉴别要点\n\n排除急性冠脉综合征。',
              language: 'markdown',
            }, { id: 'call-dual-create-1' }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已创建门诊鉴别诊断要点。')])
      }

      if (phase === 'widget') {
        widgetCalls += 1
        if (widgetCalls === 1) {
          return fauxAssistantMessage([
            fauxToolCall('show_widget', {
              title: '住院出入量趋势图',
              html: '<div class="card"><h3>住院出入量</h3><p>净平衡 -450 mL</p></div>',
              sources: [{ kind: 'vital', label: '住院 24h 出入量' }],
            }, { id: 'call-dual-widget-1' }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已绘制住院出入量趋势图。')])
      }

      if (phase === 'read-promoted') {
        readPromotedCalls += 1
        if (readPromotedCalls === 1) {
          return fauxAssistantMessage([
            fauxToolCall('read_artifact', { artifactId: promotedArtifactId }, { id: 'call-dual-read-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (readPromotedCalls === 2) {
          return fauxAssistantMessage([
            fauxToolCall('update_artifact', {
              artifactId: promotedArtifactId,
              expectedVersionId: promotedVersionId,
              title: '住院出入量趋势图（已补充利尿剂标注）',
              content: '<div class="card"><h3>住院出入量 v2</h3><p>呋塞米 20mg iv 后净平衡 -620 mL</p></div>',
            }, { id: 'call-dual-update-1' }),
          ], { stopReason: 'toolUse' })
        }
        const lastTool = context.messages[context.messages.length - 1]
        const ok = lastTool?.role === 'toolResult' && lastTool.isError === false
        return fauxAssistantMessage([fauxText(ok ? '住院会话内已成功读写晋升产物。' : '读写产物失败。')])
      }

      if (phase === 'focused') {
        const last = context.messages[context.messages.length - 1]
        if (last?.role === 'user') {
          return fauxAssistantMessage([
            fauxToolCall('read_artifact', { artifactId: focusedTargetArtifactId }, { id: 'call-dual-focused-read-1' }),
          ], { stopReason: 'toolUse' })
        }
        const ok = last?.role === 'toolResult' && last.isError === false
        return fauxAssistantMessage([fauxText(ok ? '已成功跨角色读取聚焦产物并继续分析。' : '跨角色读取聚焦产物失败。')])
      }

      return fauxAssistantMessage([fauxText('已基于聚焦产物继续分析。')])
    })

    const dualCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const otherDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const ctxRes = await runtime.app.request('/api/auth/context', {
      headers: { cookie: dualCookie },
    })
    expect(ctxRes.status).toBe(200)
    const ctxBody = (await ctxRes.json()) as {
      availableRoles: Array<{ id: string; code: string }>
    }
    const outpatientRole = ctxBody.availableRoles.find(r => r.code === 'outpatient-doctor')!
    const inpatientRole = ctxBody.availableRoles.find(r => r.code === 'inpatient-doctor')!

    // 1. Switch to outpatient-doctor and create a general artifact
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: dualCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: outpatientRole.id }),
    })).status).toBe(200)

    const outSess = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({ title: '门诊通用产物会话', encounterId: null, presentationEnabled: true }),
    })).json())

    const outSendRes = await runtime.app.request(`/api/agents/sessions/${outSess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({ content: '帮我整理门诊鉴别诊断要点' }),
    })
    expect(outSendRes.status).toBe(202)
    const outDetail = await waitForIdle(
      runtime,
      dualCookie,
      outSess.session.sessionId,
      d => d.messages.some(m => m.blocks.some(b => b.type === 'artifact')),
    )
    const outArtifactBlock = outDetail.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'artifact')
    expect(outArtifactBlock?.type).toBe('artifact')
    const outArtifactId = outArtifactBlock!.type === 'artifact' ? outArtifactBlock!.artifactId : ''
    const outVersionId = outArtifactBlock!.type === 'artifact' ? outArtifactBlock!.versionId : ''

    // 2. Switch to inpatient-doctor and verify cross-role access to the outpatient-created artifact
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: dualCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: inpatientRole.id }),
    })).status).toBe(200)

    const listInpatientRes = await runtime.app.request('/api/artifacts', {
      headers: { cookie: dualCookie },
    })
    expect(listInpatientRes.status).toBe(200)
    const listedInpatient = listArtifactsResponseSchema.parse(await listInpatientRes.json())
    expect(listedInpatient.items.some(i => i.artifactId === outArtifactId)).toBe(true)

    const detailInpatientRes = await runtime.app.request(`/api/artifacts/${outArtifactId}`, {
      headers: { cookie: dualCookie },
    })
    expect(detailInpatientRes.status).toBe(200)
    expect(getArtifactDetailResponseSchema.parse(await detailInpatientRes.json()).artifact.roleCode).toBe('outpatient-doctor')

    // Cross-role restore on outpatient-created artifact while acting as inpatient-doctor also succeeds
    const crossRestoreRes = await runtime.app.request(
      `/api/artifacts/${outArtifactId}/versions/${outVersionId}/restore`,
      {
        method: 'POST',
        headers: mockHeaders(dualCookie),
        body: JSON.stringify({ expectedVersionId: outVersionId }),
      },
    )
    expect(crossRestoreRes.status).toBe(201)
    const crossRestored = artifactMutationResponseSchema.parse(await crossRestoreRes.json())
    expect(crossRestored.version.revision).toBe(2)

    // 3. Create an inpatient session and render a widget in it, plus test focusedArtifact follow-up with tool read_artifact
    const inSess = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({ title: '住院查房可视化会话', encounterId: null, presentationEnabled: true }),
    })).json())

    phase = 'focused'
    focusedTargetArtifactId = outArtifactId
    const focusedRes = await runtime.app.request(`/api/agents/sessions/${inSess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({
        content: '结合刚才的门诊要点补充住院随访建议',
        focusedArtifact: {
          artifactId: outArtifactId,
          versionId: crossRestored.version.versionId,
        },
      }),
    })
    expect(focusedRes.status).toBe(202)
    const focusedDone = await waitForIdle(
      runtime,
      dualCookie,
      inSess.session.sessionId,
      d => d.messages.some(m => m.blocks.some(b => b.type === 'text' && b.text.includes('已成功跨角色读取聚焦产物'))),
    )
    expect(focusedDone.messages.some(m => m.blocks.some(b => b.type === 'text' && b.text.includes('已成功跨角色读取聚焦产物')))).toBe(true)

    phase = 'widget'
    const widgetSendRes = await runtime.app.request(`/api/agents/sessions/${inSess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({ content: '画一下住院出入量趋势图' }),
    })
    expect(widgetSendRes.status).toBe(202)
    const inDetail = await waitForIdle(
      runtime,
      dualCookie,
      inSess.session.sessionId,
      d => d.messages.some(m => m.blocks.some(b => b.type === 'widget')),
    )
    const widgetBlock = inDetail.messages.flatMap(m => m.blocks).find(b => b.type === 'widget')
    expect(widgetBlock?.type).toBe('widget')
    const widgetCallId = widgetBlock!.type === 'widget' ? widgetBlock!.callId : ''

    // 4. Switch BACK to outpatient-doctor, promote the inpatient session's widget -> must persist roleCode='inpatient-doctor'
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: dualCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: outpatientRole.id }),
    })).status).toBe(200)

    const promoteRes = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({
        sessionId: inSess.session.sessionId,
        callId: widgetCallId,
      }),
    })
    expect(promoteRes.status).toBe(201)
    const promoted = artifactMutationResponseSchema.parse(await promoteRes.json())
    expect(promoted.artifact.roleCode).toBe('inpatient-doctor')
    promotedArtifactId = promoted.artifact.artifactId
    promotedVersionId = promoted.version.versionId

    // 5. Continue chatting in that inpatient session (while active as outpatient-doctor!):
    // model tools read_artifact + update_artifact run under session meta.roleCode='inpatient-doctor' -> must NOT 403!
    phase = 'read-promoted'
    const followUpRes = await runtime.app.request(`/api/agents/sessions/${inSess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(dualCookie),
      body: JSON.stringify({
        content: '读取刚才保存的出入量产物并补充利尿剂标注',
        focusedArtifact: {
          artifactId: promotedArtifactId,
          versionId: promotedVersionId,
        },
      }),
    })
    expect(followUpRes.status).toBe(202)
    const afterUpdate = await waitForIdle(
      runtime,
      dualCookie,
      inSess.session.sessionId,
      d => d.messages.length > inDetail.messages.length + 1,
    )
    const finalText = afterUpdate.messages
      .flatMap(m => m.blocks)
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(finalText).toContain('住院会话内已成功读写晋升产物')

    const updatedDetailRes = await runtime.app.request(`/api/artifacts/${promotedArtifactId}`, {
      headers: { cookie: dualCookie },
    })
    expect(updatedDetailRes.status).toBe(200)
    expect(getArtifactDetailResponseSchema.parse(await updatedDetailRes.json()).artifact.currentRevision).toBe(2)

    // 6. Cross-account isolation: another doctor account MUST receive 403 for both artifacts
    const otherReadOut = await runtime.app.request(`/api/artifacts/${outArtifactId}`, {
      headers: { cookie: otherDoctorCookie },
    })
    expect(otherReadOut.status).toBe(403)
    const otherReadPromoted = await runtime.app.request(`/api/artifacts/${promotedArtifactId}`, {
      headers: { cookie: otherDoctorCookie },
    })
    expect(otherReadPromoted.status).toBe(403)
    const otherListRes = await runtime.app.request('/api/artifacts', {
      headers: { cookie: otherDoctorCookie },
    })
    expect(otherListRes.status).toBe(200)
    const otherList = listArtifactsResponseSchema.parse(await otherListRes.json())
    expect(otherList.items.some(i => i.artifactId === outArtifactId || i.artifactId === promotedArtifactId)).toBe(false)
  })

  it('supports standard limit/cursor/offset pagination on GET /api/artifacts/:artifactId/versions with total and nextCursor', async () => {
    const runtime = await createRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const ctx = await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: doctorCookie },
    })).json() as { actor: { workspaceId: string; epoch: string; roleCode: string; actorId: string } }

    const created = runtime.artifacts.createArtifact({
      actor: ctx.actor,
      scope: { encounterId: null, caseId: null, patientId: null },
      originatingSessionId: 'asess-paging-test',
      originatingCallId: 'call-paging-1',
      kind: 'markdown',
      title: '分页版本测试产物',
      content: '版本 1 正文',
      language: 'markdown',
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      sources: [],
      idempotencyScope: 'test-paging',
      idempotencyKey: 'paging-v1',
    })

    let expectedVersionId = created.version.versionId
    for (let rev = 2; rev <= 5; rev += 1) {
      const updated = runtime.artifacts.updateArtifact({
        actor: ctx.actor,
        sourceSessionId: 'asess-paging-test',
        artifactId: created.artifact.artifactId,
        expectedVersionId,
        content: `版本 ${rev} 正文`,
        idempotencyScope: 'test-paging',
        idempotencyKey: `paging-v${rev}`,
      })
      expectedVersionId = updated.version.versionId
    }

    const page1Res = await runtime.app.request(
      `/api/artifacts/${created.artifact.artifactId}/versions?limit=2`,
      { headers: { cookie: doctorCookie } },
    )
    expect(page1Res.status).toBe(200)
    const page1 = listArtifactVersionsResponseSchema.parse(await page1Res.json())
    expect(page1.versions.map(v => v.revision)).toEqual([5, 4])
    expect(page1.total).toBe(5)
    expect(page1.nextCursor).toBe('rev:4')

    // Append a new revision (v6) between page 1 and page 2: keyset cursor must NOT repeat v4 or skip older versions
    runtime.artifacts.updateArtifact({
      actor: ctx.actor,
      sourceSessionId: 'asess-paging-test',
      artifactId: created.artifact.artifactId,
      expectedVersionId,
      content: '版本 6 正文（翻页期间新增）',
      idempotencyScope: 'test-paging',
      idempotencyKey: 'paging-v6',
    })

    const page2Res = await runtime.app.request(
      `/api/artifacts/${created.artifact.artifactId}/versions?limit=2&cursor=${page1.nextCursor}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(page2Res.status).toBe(200)
    const page2 = listArtifactVersionsResponseSchema.parse(await page2Res.json())
    expect(page2.versions.map(v => v.revision)).toEqual([3, 2])
    expect(page2.total).toBe(6)
    expect(page2.nextCursor).toBe('rev:2')

    const page3Res = await runtime.app.request(
      `/api/artifacts/${created.artifact.artifactId}/versions?limit=2&cursor=${page2.nextCursor}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(page3Res.status).toBe(200)
    const page3 = listArtifactVersionsResponseSchema.parse(await page3Res.json())
    expect(page3.versions.map(v => v.revision)).toEqual([1])
    expect(page3.total).toBe(6)
    expect(page3.nextCursor).toBeNull()

    // Offset parameter also works directly
    const offsetRes = await runtime.app.request(
      `/api/artifacts/${created.artifact.artifactId}/versions?limit=2&offset=4`,
      { headers: { cookie: doctorCookie } },
    )
    expect(offsetRes.status).toBe(200)
    const offsetPage = listArtifactVersionsResponseSchema.parse(await offsetRes.json())
    expect(offsetPage.versions.map(v => v.revision)).toEqual([2, 1])
    expect(offsetPage.total).toBe(6)
    expect(offsetPage.nextCursor).toBeNull()

    // Invalid cursor returns 400
    const badCursorRes = await runtime.app.request(
      `/api/artifacts/${created.artifact.artifactId}/versions?cursor=not-a-number`,
      { headers: { cookie: doctorCookie } },
    )
    expect(badCursorRes.status).toBe(400)
  })
})
