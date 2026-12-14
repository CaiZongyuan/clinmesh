import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { commandResponseSchema, registrationCatalogSchema, scenarioStateSchema, triageResponseSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema, syntheticCaseRegistrationListSchema } from '@clinmesh/contracts/scenario'
import { expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

it('管理员只准备冠心病门诊，登记员带出专病号，正式接诊才采用冠心病包', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-entry-'))
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const admin = await signIn(runtime)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = registrar) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const prepare = (cookie: string) => post('/api/sim/v1/synthetic-cases/golden-pack/prepare', cookie, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient' },
  })
  expect((await prepare(registrar)).status).toBe(403)
  const response = await prepare(admin)
  expect(response.status, await response.clone().text()).toBe(200)
  const prepared = authoredCasePackPrepareResponseSchema.parse(await response.json()).data
  expect(prepared.cases).toMatchObject([{ draftId: 'fh-premature-cad-clue-v1', case: { status: 'brief-ready' } }])
  expect((await prepare(admin)).status).toBe(200)
  const queue = async () => syntheticCaseRegistrationListSchema.parse(await get('/api/his/v1/registration/synthetic-cases'))
  const items = (await queue()).items
  expect(items).toMatchObject([{ caseId: prepared.cases[0]!.case!.caseId, suggestedVisitTypeId: 'visit-specialist-cad' }])
  const patient = items[0]!
  const catalog = async () => registrationCatalogSchema.parse(await get('/api/his/v1/catalogs/registration'))
  const choices = await catalog()
  expect(choices.visitTypes.map(item => item.id)).toEqual(['visit-general', 'visit-specialist-cad'])
  const start = await post('/api/his/v1/synthetic-cases/' + patient.caseId + '/actions/start-outpatient-visit', registrar, {
    activeBriefRevision: patient.activeBriefRevision, departmentId: choices.departments[0]!.id,
    expectedCaseRevision: patient.caseRevision, locationId: choices.locations[0]!.id,
    visitDate: choices.virtualDate, visitTypeId: patient.suggestedVisitTypeId,
  })
  expect(start.status, await start.clone().text()).toBe(200)
  const receipt = commandResponseSchema(startSyntheticCaseResultSchema).parse(await start.json())
  const visit = receipt.data
  expect(receipt.effects
    .some(effect => effect.reference.startsWith('PatientPackBinding/'))).toBe(false)
  const triage = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/record-triage',
    await signIn(runtime, 'triage@demo.clinmesh.local'), {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
      input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: '复查血脂', oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.7 },
    })
  expect(triage.status).toBe(200)
  const { doctorTaskId } = triageResponseSchema.parse(await triage.json()).data
  const first = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/start-first-visit', doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: '2', [`Task/${doctorTaskId}`]: '1' }, input: {},
  })
  expect(first.status).toBe(200)
  const started = await first.json()
  expect(started.effects).toContainEqual(expect.objectContaining({ reference: expect.stringMatching(/^PatientPackBinding\//) }))
  const packs = diseasePackRuntimeBundleSchema.parse(await get('/api/his/v1/outpatient/cases/' + visit.outpatientCaseId + '/disease-packs', doctor))
  expect(packs.packs.find(pack => pack.packId === 'coronary-cad')).toMatchObject({
    bindingStatus: 'adopted', bindingSource: 'specialist-visit',
  })
  expect((await prepare(admin)).status).toBe(200)
  expect((await queue()).total).toBe(0)
  for (const timing of ['encounter-open&includeDismissed=true', 'report-arrived']) {
    const prompts = await runtime.app.request('/api/his/v1/doctor/cases/' + visit.outpatientCaseId + '/clinical-prompts?timing=' + timing, { headers: { cookie: doctor } })
    expect(prompts.status, timing + ' ' + (prompts.ok ? '' : await prompts.text())).toBe(200)
  }
  expect((await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})).status).toBe(200)
  expect((await catalog()).visitTypes.map(item => item.id)).toContain('visit-specialist-cad')
}, 60_000)
