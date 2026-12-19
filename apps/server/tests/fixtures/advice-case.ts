import { randomUUID } from 'node:crypto'
import { doctorQueueSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { documentReceiptSchema, intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { signIn } from './imaging-scenario.ts'
import { createTestClinMeshRuntime } from './test-runtime.ts'
import { expect } from 'vitest'

export async function setupConsultedCoronaryCase(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  draftId: 'chest-a' | 'chest-b',
  complaintText: string,
  submitMaterial: boolean,
) {
  const admin = await signIn(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': key },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const selection = {
    draftId,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const prepRes = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection },
  }, selection.runId)
  expect(prepRes.status, await prepRes.clone().text()).toBe(200)
  const prepared = authoredCasePackPrepareResponseSchema.parse(await prepRes.json()).data
  const handoff = prepared.handoff!
  expect(handoff.patientEntryPath).toMatch(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/)

  const entryToken = handoff.patientEntryPath!.split('#')[1]!
  const exchange = await post('/api/patient-channel/exchange', '', { entryToken })
  expect(exchange.status).toBe(200)
  const pageId = exchange.headers.get('x-patient-page')!
  const patientHeaders = {
    origin: 'http://localhost',
    'content-type': 'application/json',
    'x-patient-page': pageId,
    cookie: exchange.headers.get('set-cookie')!.split(';')[0]!,
  }
  const reply = async (body: unknown) => intakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', {
    method: 'POST', headers: patientHeaders, body: JSON.stringify(body),
  })).json())

  let view = await reply({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  let materialReceipt: { documentId: string; version: number } | undefined
  if (submitMaterial) {
    const matRes = await runtime.app.request('/api/patient-channel/documents/material', {
      method: 'POST',
      headers: { ...patientHeaders, 'idempotency-key': randomUUID() },
    })
    expect(matRes.status, await matRes.clone().text()).toBe(200)
    materialReceipt = documentReceiptSchema.parse(await matRes.json())
  }
  for (const value of [complaintText, '现在没有不舒服', '5']) {
    if (view.status !== 'active') throw new Error('预问诊未处于答题态')
    view = await reply({ action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value })
  }
  if (view.status !== 'active') throw new Error('预问诊未处于可提交态')
  expect(await reply({ action: 'submit', revision: view.revision })).toMatchObject({ status: 'submitted' })

  const waiting = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const item = waiting.items.find(row => row.caseId === handoff.outpatientCaseId)!
  const started = await post(`/api/his/v1/encounters/${item.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${item.encounterId}`]: item.encounterVersion, [`Task/${item.taskId}`]: item.taskVersion },
    input: {},
  })
  expect(started.status, await started.clone().text()).toBe(200)
  const detail = await get(`/api/his/v1/doctor/cases/${item.caseId}`, doctor)
  return { admin, doctor, caseId: item.caseId, encounterId: item.encounterId, patientId: detail.patient.id as string, materialReceipt, get, post }
}

export async function dispatchAutomaticInvestigation(runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>) {
  // 自动交接先进入缴费阶段，再结算一张申请。付款后才有受理、执行和回报事件。
  runtime.caseSimulation.advanceHandoffs?.()
  runtime.caseSimulation.advanceHandoffs?.()
  await runtime.dispatchPending()
}
