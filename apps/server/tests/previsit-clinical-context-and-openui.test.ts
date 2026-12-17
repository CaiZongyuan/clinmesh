import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { PREVISIT_CLINICAL_CONTEXT_PORT } from '../src/modules/outpatient/ports.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function setupPrevisitWithContext(
  context: TestContext,
  options: {
    provider?: JsonChatCompletionsProvider
    priorConditions?: Array<{ code: string; display: string }>
    priorMedications?: string[]
    priorAllergies?: string[]
    departmentId?: string
    worldMode?: 'sandbox' | 'live'
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'previsit-1011-'))
  const password = 'Synthetic-Intake-1011!'
  const origin = 'http://localhost'
  const runtime = await createTestClinMeshRuntime({
    databasePath: join(root, 'db.sqlite'),
    migrationMode: 'apply',
    ...(options.provider && { chatCompletionsProvider: options.provider, consultationModel: 'controlled-intake' }),
    demoPassword: password,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-previsit-auth-secret-1011',
    cursorSecret: 'synthetic-previsit-cursor-secret-1011',
  })
  context.onTestFinished(async () => {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  })

  const visit = await createTriagedCase(runtime, password)
  const { actor: doctorActor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))

  for (const [idx, cond] of (options.priorConditions ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'Condition',
      id: `prior-cond-${idx}-${randomUUID().slice(0, 8)}`,
      clinicalStatus: { coding: [{ code: 'active' }] },
      verificationStatus: { coding: [{ code: 'confirmed' }] },
      code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: cond.code, display: cond.display }], text: cond.display },
      subject: { reference: `Patient/${visit.patient.id}` },
    })
  }
  for (const [idx, med] of (options.priorMedications ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'MedicationRequest',
      id: `prior-med-${idx}-${randomUUID().slice(0, 8)}`,
      status: 'active',
      intent: 'order',
      medication: { concept: { text: med } },
      subject: { reference: `Patient/${visit.patient.id}` },
    })
  }
  for (const [idx, allergy] of (options.priorAllergies ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'AllergyIntolerance',
      id: `prior-allergy-${idx}-${randomUUID().slice(0, 8)}`,
      clinicalStatus: { coding: [{ code: 'active' }] },
      code: { text: allergy },
      patient: { reference: `Patient/${visit.patient.id}` },
    })
  }

  const issue = () => runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
  })
  const entry = issueEntryResponseSchema.parse(await (await issue()).json())
  const headers = { origin, 'content-type': 'application/json' }
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers,
    body: JSON.stringify({ entryToken: entry.entryToken }),
  })
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const request = (body?: unknown) => runtime.app.request('/api/patient-channel/previsit', {
    headers: { ...headers, cookie, 'x-patient-page': entry.data.sessionId },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
  })
  const startVisit = () => runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST',
    headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({
      input: {},
      expectedVersions: {
        [`Encounter/${visit.registration.encounterId}`]: '2',
        [`Task/${visit.triage.doctorTaskId}`]: '1',
      },
    }),
  })
  const readSummary = () => runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, {
    headers: { cookie: visit.doctorCookie },
  })

  return { runtime, visit, doctorActor, request, startVisit, readSummary, password }
}

it('PrevisitClinicalContextPort 动态读取获准专病采集项与可见既往记录，并严格屏蔽未核验手机端既往 PHI 与专病包名', async context => {
  const seenPayloads: unknown[] = []
  let callIndex = 0
  const { runtime, visit, doctorActor, request } = await setupPrevisitWithContext(context, {
    priorConditions: [
      { code: 'I10', display: '原发性高血压' },
      { code: 'I25.1', display: '冠状动脉粥样硬化性心脏病' },
    ],
    priorMedications: ['阿托伐他汀钙片'],
    priorAllergies: ['磺胺类药物'],
    provider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        seenPayloads.push(input.userPayload)
        callIndex += 1
        return {
          model: input.model,
          content: JSON.stringify({
            reply: callIndex === 1 ? '您以前有原发性高血压' : callIndex === 2
              ? '明白，发作最明显时大概几分难受呢？' : '您现在还在吃阿托伐他汀钙片吗？',
            guides: ['冠心病与冠脉介入专病包', '磺胺类药物'], card: null, changes: [], intents: [],
            gap: 'severity', closure: null, needsOnsite: false,
          }),
        }
      },
    },
  })

  // Direct verification of PrevisitClinicalContextPort registered by clinical-evidence
  const port = runtime.moduleHost.ports.tryResolve(PREVISIT_CLINICAL_CONTEXT_PORT)
  expect(port).toBeDefined()
  const snapshot = port!.resolveContext({
    context: doctorActor,
    patientId: visit.patient.id,
    departmentId: 'department-general-medicine',
    departmentCode: 'GM',
    chiefComplaintText: '走路胸闷三周',
  })
  expect(snapshot.visiblePriorConditions).toEqual(expect.arrayContaining(['原发性高血压', '冠状动脉粥样硬化性心脏病']))
  expect(snapshot.visiblePriorMedications).toContain('阿托伐他汀钙片')
  expect(snapshot.visibleAllergies).toContain('磺胺类药物')
  expect(snapshot.matchedPacks.length).toBeGreaterThan(0)
  expect(snapshot.matchedPacks.some(pack => pack.questionHints.length > 0)).toBe(true)
  for (const hint of snapshot.matchedPacks.flatMap(pack => pack.questionHints)) {
    expect(hint).not.toHaveProperty('category')
    expect(hint).toMatchObject({ itemId: expect.any(String), promptZh: expect.any(String) })
  }

  // Initial identity view exposes real registration & queue context and ZERO prior PHI / pack names
  const identityView = intakeViewSchema.parse(await (await request()).json())
  expect(identityView.status).toBe('identity')
  if (identityView.status !== 'identity') throw new Error('expected identity')
  expect(identityView.registration).toMatchObject({
    hospital: expect.any(String),
    department: expect.any(String),
    visitDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  })
  expect(identityView.queue).toMatchObject({
    aheadCount: expect.any(Number),
    statusLabel: expect.any(String),
  })
  const identityRaw = JSON.stringify(identityView)
  expect(identityRaw).not.toMatch(/原发性高血压|冠状动脉粥样硬化性心脏病|阿托伐他汀|磺胺|专病包|coronary-cad|matchedPacks|visiblePrior/)

  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })

  // Turn 1: model leaks historical diagnosis -> deterministically blocked and safely degraded
  const turn1 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: 1,
    cardId: 'complaint',
    version: 1,
    value: '最近走路胸口发紧，现在没有不舒服',
  })).json())
  expect(turn1.status).toBe('active')
  if (turn1.status !== 'active') throw new Error('expected active')
  expect(turn1.card.question).toBe('这个问题请医生当面判断。')
  expect(JSON.stringify(seenPayloads)).not.toMatch(/原发性高血压|磺胺|专病包|matchedPacks|visiblePrior/)
  const turn1Raw = JSON.stringify(turn1)
  expect(turn1Raw).not.toMatch(/冠状动脉粥样硬化性心脏病|原发性高血压|冠心病|专病包|coronary-cad/)
  expect(seenPayloads).toHaveLength(1)

  // 引导中出现包名，安全的回复保留。
  const turn2 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: turn1.revision,
    cardId: turn1.card.id,
    version: turn1.card.version,
    value: '大概五分钟',
  })).json())
  expect(turn2.status).toBe('active')
  if (turn2.status !== 'active') throw new Error('expected active')
  expect(turn2.guidance).toBe('model')
  expect(turn2.card.question).toBe('明白，发作最明显时大概几分难受呢？')
  expect(turn2.openuiProgram).toBeUndefined()
  expect(JSON.stringify(turn2)).not.toMatch(/专病包|冠心病/)

  const confirm = async (view: typeof turn2, value: string) => {
    const result = intakeViewSchema.parse(await (await request({
      action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value,
    })).json())
    if (result.status !== 'active') throw new Error('预期对话继续')
    return result
  }
  const turn3 = await confirm(turn2, '我想续方')
  expect(turn3.card.question).toBe('这个问题请医生当面判断。')
  const turn4 = await confirm(turn3, '我想续阿托伐他汀钙片')
  expect(turn4.card.question).toBe('您现在还在吃阿托伐他汀钙片吗？')
})
