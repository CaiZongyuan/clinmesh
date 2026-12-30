import { apiErrorSchema } from '@clinmesh/contracts/his'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
import { adminDiseasePackEnablementResponseSchema } from '@clinmesh/contracts/disease-pack'
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import { enableLegacyPack } from './fixtures/legacy-pack-toggle.ts'
import { subjectPackReadResponseSchema, subjectPackWriteResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { bindInProcessDelegatedSessionRequest, createBusinessClock, CommandExecutor, FhirRepository, commandRequestHash } from '../src/kernel/index.ts'
import { adoptClinicalChangesetResponseSchema, editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { z } from 'zod'
import { selectAdditionalDoctorRole } from './fixtures/outpatient-workflow-http-helpers.ts'
import { HOSPITAL_CATALOG_PORT } from '../src/modules/hospital-catalog/index.ts'
import { CLINICAL_REPORTED_FACTS_PORT, DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { PACK_SELECTION_PORT, SUBJECT_PACK_TRANSACTION_PORT, type PackBindingPlanImpactPort } from '../src/modules/clinical-evidence/ports.ts'
import { clinicalReportedFactSchema } from '@clinmesh/contracts/clinical-reported-fact'
import { clinicalFactLedgerSchema, clinicalFactVerificationResponseSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { confirmPatientPackBindingResponseSchema, exitImpactResponseSchema, readPatientPackBindingsResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { previewExitCli, readSubjectCli, writeEnrollmentCli, readCarePlanCli } from './fixtures/patient-pack-cli.ts'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { confirmDiagnosisResponseSchema, diagnosisDraftResponseSchema, directIntakeResponseSchema } from '@clinmesh/contracts/his'
import { AuditQuery, WorkspaceRepository } from '../src/kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { PatientPackBindingService } from '../src/modules/clinical-evidence/application/patient-pack-binding-service.ts'
import { PatientPackBindingRepository } from '../src/modules/clinical-evidence/infra/patient-pack-binding-repository.ts'
import { PACK_BINDING_PLAN_IMPACT_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createPatientResponseSchema, doctorQueueSchema, registrationCatalogSchema, registrationResponseSchema, triageResponseSchema, startVisitResponseSchema } from '@clinmesh/contracts/his'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { inpatientDischargeResponseSchema } from '@clinmesh/contracts/inpatient-discharge'
import { inpatientFullClinicalResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import { createPciPaymentDrgFixture, parsePciResponse, preparePciPaymentDrgFixture } from './fixtures/pci-payment-drg.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'
import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { assembleDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function open(existingRoot?: string, beforePackReviewCommit?: (taskKey: string) => Promise<void>, packBindingPlanImpact?: PackBindingPlanImpactPort) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'clinmesh-866-'))
  if (!roots.includes(root)) roots.push(root)
  const runtime = await createClinMeshRuntime({
    businessNow: () => new Date('2026-08-24T01:00:00Z'),
    ...(packBindingPlanImpact ? { packBindingPlanImpact } : {}),
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-866-at-least-32',
    cursorSecret: 'synthetic-cursor-secret-866-at-least-32', demoPassword: 'Synthetic-Password-Aa1!', migrationMode: 'apply',
    trustedOrigins: ['http://localhost'], skipStartupExamVerification: true, passwordHasher: FAST_TEST_PASSWORD_HASHER,
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
    ...(beforePackReviewCommit && { beforePackReviewCommit }),
  })
  runtimes.push(runtime)
  const login = async (email = 'doctor@demo.clinmesh.local') => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password: 'Synthetic-Password-Aa1!' }) })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    return { cookie, actor: (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  }
  const post = async (email: string, path: string, input: unknown, expectedVersions: Record<string, string> = {}) => {
    const session = await login(email)
    const response = await runtime.app.request(path, { method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input, expectedVersions }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const doctor = await login()
  const read = (patientId: string, session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings`, { headers: { cookie: session.cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! } })
  const confirm = (patientId: string, body: unknown, key: string = randomUUID(), session = doctor, origin = 'http://localhost') => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/confirm`, {
    method: 'POST', headers: { cookie: session.cookie, origin, 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input: body }),
  })
  const preview = (patientId: string, session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/coronary-cad/exit-impact`, { headers: { cookie: session.cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! } })
  const exit = (patientId: string, input: unknown, key: string = randomUUID(), session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/exit`, {
    method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input }),
  })
  const assign = (patientId: string) => runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(doctor.actor, {
    subjectKind: 'patient', subjectId: patientId, patientId, organizationId: doctor.actor.organizationId!, practitionerRoleId: doctor.actor.practitionerRoleId!,
  }))
  return { root, runtime, login, post, doctor, read, confirm, preview, exit, assign }
}
async function startCase(w: Awaited<ReturnType<typeof open>>, chiefComplaint = '合成常规复诊') {
  const registrar = 'registrar@demo.clinmesh.local'
  const patient = createPatientResponseSchema.parse(await w.post(registrar, '/api/his/v1/patients', { birthDate: '1964-06-15', gender: 'male', identifier: `SYN-866-${randomUUID()}`, name: '合成入组患者' })).data.patient
  const session = await w.login(registrar)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: session.cookie } })).json())
  const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  expect(generalDepartment).toBeDefined()
  expect(generalLocation).toBeDefined()
  const registered = registrationResponseSchema.parse(await w.post(registrar, '/api/his/v1/registrations/actions/register', {
    departmentId: generalDepartment!.id, locationId: generalLocation!.id, patientId: patient.id,
    visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id,
  }, { [`Patient/${patient.id}`]: patient.versionId })).data
  const triaged = triageResponseSchema.parse(await w.post('triage@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
    acuityCode: 'level-2', chiefComplaint, pulseBpm: 72, temperatureC: 36.5, respirationBpm: 18,
    bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98,
  }, { [`Encounter/${registered.encounterId}`]: '1', [`Task/${registered.queueTaskId}`]: '1' })).data
  const started = startVisitResponseSchema.parse(await w.post('doctor@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, { [`Encounter/${registered.encounterId}`]: triaged.encounterVersion, [`Task/${triaged.doctorTaskId}`]: '1' }))
  const queue = doctorQueueSchema.parse(await (await w.runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: w.doctor.cookie } })).json())
  return { patientId: patient.id, caseId: queue.items.find(item => item.encounterId === registered.encounterId)!.caseId, encounterId: registered.encounterId, encounterVersion: started.data.encounterVersion, identifier: patient.identifier }
}

it('W5-4e 受信预加载仅召回本次建议，不允许跨患者或自报自动依据', async () => {
  const world = await open()
  const { patientId, caseId } = await startCase(world)
  const context = world.doctor.actor
  const visit = { kind: 'outpatient' as const, id: caseId, patientId }
  const port = world.runtime.moduleHost.ports.resolve(PACK_SELECTION_PORT)
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const read = () => declarations.readSubjectBindings!(context, { subjectKind: 'outpatient', subjectId: caseId, patientId })
  const cue = { kind: 'candidate-preload' as const, sourceId: 'synthetic-cue', version: '2', conceptCodes: ['I25.1'] }
  expect(() => port.suggest(context, { ...visit, patientId: 'different' }, cue)).toThrow()
  const forged = { ...cue, sourceKind: 'confirmed-diagnosis' }
  expect(() => port.suggest(context, visit, forged)).toThrow()
  expect(read().items).toEqual([])
  port.suggest(context, visit, cue)
  port.suggest(context, visit, cue)
  port.suggest(context, visit, { ...cue, version: '1' })
  expect(read().items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'suggested', revision: 1, evidence: [{ sourceReference: 'candidate-preload/synthetic-cue', sourceVersion: '2' }] })
  expect(read().enrollments).toEqual([])
  const response = await world.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/toggle`, {
    method: 'POST', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ input: { expectedVersion: 1, overrideMode: 'enabled', note: '确认本次建议' } }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await response.json()).data.bindingStatus).toBe('adopted')
  expect(read().items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({
    status: 'adopted', sourceKind: 'clinician-confirm', revision: 2,
    evidence: [{ kind: 'clinician-confirm', suggestions: [{ sourceReference: 'candidate-preload/synthetic-cue', sourceVersion: '2' }] }],
  })
  expect(read().enrollments).toEqual([])
})

function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, resolve: release }
}

it.each([true, false])('W5-4e 两次候选并发，旧事件先提交=%s 时只保留最新依据', async olderFirst => {
  const gates = [barrier(), barrier()]
  const tasks: string[] = []
  const world = await open(undefined, key => gates[tasks.push(key) - 1]!.promise)
  const { patientId, caseId } = await startCase(world)
  const context = world.doctor.actor
  const visit = { kind: 'outpatient' as const, id: caseId, patientId }
  const port = world.runtime.moduleHost.ports.resolve(PACK_SELECTION_PORT)
  for (const version of ['9', '10']) port.suggest(context, visit, { kind: 'phenotype', sourceId: 'synthetic', version, conceptCodes: ['I25.1'] })
  expect(new Set(tasks).size).toBe(2)
  for (const gate of olderFirst ? gates : gates.reverse()) {
    gate.resolve()
    await gate.promise
  }
  const result = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).readSubjectBindings!(context, { subjectKind: visit.kind, subjectId: caseId, patientId })
  expect(result.items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'suggested', evidence: [{ sourceVersion: '10' }] })
})

it.each([true, false])('W5-4e 新线索不命中，旧任务先释放=%s，重启仍拒绝旧版', async olderFirst => {
  const gates: ReturnType<typeof barrier>[] = []
  const world = await open(undefined, () => {
    const gate = barrier()
    gates.push(gate)
    return gate.promise
  })
  const { patientId, caseId } = await startCase(world)
  const visit = { kind: 'outpatient' as const, id: caseId, patientId }
  const send = (current: typeof world, version: string, code: string) => current.runtime.moduleHost.ports.resolve(PACK_SELECTION_PORT)
    .suggest(current.doctor.actor, visit, { kind: 'phenotype', sourceId: 'changing', version, conceptCodes: [code] })
  const read = (current: typeof world) => current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .readSubjectBindings!(current.doctor.actor, { subjectKind: visit.kind, subjectId: caseId, patientId }).items
  send(world, '8', 'I25.1')
  const initial = gates.shift()!
  initial.resolve()
  await initial.promise
  expect(read(world).map(item => item.binding.packId)).toEqual(['coronary-cad', 'familial-hypercholesterolemia'])
  send(world, '9', 'I25.1')
  send(world, '10', 'NO-MATCH')
  for (const gate of olderFirst ? gates : gates.reverse()) {
    gate.resolve()
    await gate.promise
  }
  expect(read(world)).toEqual([])
  await runtimes.pop()!.close()
  const recovered = await open(world.root)
  send(recovered, '9', 'I25.1')
  expect(read(recovered)).toEqual([])
})

it('W5-4e 改命中其他包后在提交前中断，补扫保留独立来源并拒绝旧版', async () => {
  const gate = barrier()
  const world = await open(undefined, () => gate.promise)
  const { patientId, caseId } = await startCase(world)
  const visit = { kind: 'outpatient' as const, id: caseId, patientId }
  const send = (active: typeof world, sourceId: string, version: string, code: string) => active.runtime.moduleHost.ports.resolve(PACK_SELECTION_PORT)
    .suggest(active.doctor.actor, visit, { kind: 'candidate-preload', sourceId, version, conceptCodes: [code] })
  send(world, 'first', '9', 'I25.1')
  send(world, 'independent', '1', 'I25.1')
  send(world, 'first', '10', 'E11')
  await runtimes.pop()!.close()
  gate.resolve()
  const recovered = await open(world.root)
  send(recovered, 'first', '9', 'I25.1')
  const read = () => recovered.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .readSubjectBindings!(recovered.doctor.actor, { subjectKind: visit.kind, subjectId: caseId, patientId }).items.map(item => item.binding)
  expect(read()).toMatchObject([
    { packId: 'coronary-cad', revision: 1, evidence: [
      { sourceReference: 'candidate-preload/independent', sourceVersion: '1' },
      { sourceReference: 'candidate-preload/first', sourceVersion: '10' },
    ] },
    { packId: 'familial-hypercholesterolemia', revision: 1, evidence: [{ sourceReference: 'candidate-preload/independent', sourceVersion: '1' }] },
    { packId: 't2dm-renal-care', revision: 1, evidence: [{ sourceReference: 'candidate-preload/first', sourceVersion: '10' }] },
  ])
  send(recovered, 'independent', '2', 'NO-MATCH')
  expect(read()).toMatchObject([
    { packId: 'coronary-cad', revision: 2, evidence: [{ sourceReference: 'candidate-preload/first', sourceVersion: '10' }] },
    { packId: 't2dm-renal-care', revision: 1 },
  ])
})

it.each(['disable', 'adopt', 'restart', 'reset'] as const)('W5-4e 在建议提交前发生 %s 时不丢失医生决定或持久事实', async action => {
  const gate = barrier()
  const tasks = new Set<string>()
  const world = await open(undefined, key => { tasks.add(key); return gate.promise })
  const { patientId, caseId } = await startCase(world, '胸痛')
  const key = { subjectKind: 'outpatient' as const, subjectId: caseId, patientId }
  const read = (current: typeof world) => current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).readSubjectBindings!(current.doctor.actor, key).items
  expect(tasks.size).toBeGreaterThan(0)
  expect(read(world)).toEqual([])
  const pending = diseasePackRuntimeBundleSchema.parse(await (await world.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, { headers: { cookie: world.doctor.cookie } })).json())
  expect(pending.packs.find(pack => pack.packId === 'coronary-cad')).toMatchObject({ currentStageId: null, allowedTools: [], activationStatus: 'inactive' })
  expect(read(world)).toEqual([])
  if (action === 'reset') {
    const admin = await world.login('admin@demo.clinmesh.local')
    const reset = await world.runtime.app.request(`/api/sim/v1/scenario-runs/${admin.actor.scenarioRunId}/actions/reset`, {
      method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: '{}',
    })
    expect(reset.status, await reset.clone().text()).toBe(200)
    gate.resolve()
    await gate.promise
    expect(read(world)).toEqual([])
    return
  }
  if (action === 'restart') {
    await runtimes.pop()!.close()
    gate.resolve()
    const recovered = await open(world.root)
    expect(read(recovered)).toContainEqual(expect.objectContaining({ binding: expect.objectContaining({ status: 'suggested', revision: 1 }) }))
    return
  }
  const result = await world.runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/${action}`, {
    method: 'POST', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId: caseId, packId: 'coronary-cad', packVersion: '2026-12-11.r1', expectedRevision: 0, reason: '责任医生决定' } }),
  })
  expect(result.status, await result.clone().text()).toBe(200)
  gate.resolve()
  await gate.promise
  expect(read(world).find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ sourceKind: 'clinician-confirm', revision: 1, status: action === 'disable' ? 'disabled' : 'adopted' })
})

it('W5-4e 分诊主诉只产生本次建议，读取与重启不重复写入', async () => {
  const world = await open()
  const { patientId, caseId } = await startCase(world, '胸痛')
  const key = { subjectKind: 'outpatient' as const, subjectId: caseId, patientId }
  const read = (current: typeof world) => current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).readSubjectBindings!(current.doctor.actor, key)
  const snapshot = read(world)
  expect(snapshot.enrollments).toEqual([])
  expect(snapshot.items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'suggested', revision: 1, sourceKind: 'trigger-suggestion', evidence: [{ candidate: { basis: expect.arrayContaining([expect.objectContaining({ kind: 'chief-complaint' })]) } }] })
  const response = await world.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, { headers: { cookie: world.doctor.cookie } })
  const bundle = diseasePackRuntimeBundleSchema.parse(await response.json())
  expect(bundle.packs.find(item => item.packId === 'coronary-cad')).toMatchObject({ bindingStatus: 'suggested', currentStageId: null, activationStatus: 'inactive', allowedTools: [] })
  expect(read(world)).toEqual(snapshot)
  const prompts = clinicalPromptBundleSchema.parse(await (await world.runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, { headers: { cookie: world.doctor.cookie } })).json())
  expect(prompts.llmInvocationCount).toBe(0)
  expect(prompts.cards).toContainEqual(expect.objectContaining({ packId: 'coronary-cad', category: 'recognition', blockingTier: 'none' }))
  await runtimes.pop()!.close()
  expect(read(await open(world.root))).toEqual(snapshot)
})

function bindingEffects(commands: CommandExecutor) {
  const changes: unknown[] = []
  commands.subscribe((_, effects) => changes.push(...effects.filter(effect => effect.reference.startsWith('PatientPackBinding/'))))
  return changes
}

it('W5-4e 登记号别按目录编码和版本自动采用', async () => {
  const world = await open()
  const changes = bindingEffects(world.runtime.commands)
  world.runtime.database.driver.prepare("UPDATE outpatient_catalog SET code='CLINIC-CARD-CAD',version=7 WHERE item_id='visit-general'").run()
  const { patientId, caseId } = await startCase(world)
  const port = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const result = port.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId })
  expect(result.enrollments).toMatchObject([{ status: 'active', sourceKind: 'specialist-visit', revision: 1 }])
  expect(changes).toEqual([result.enrollments[0]!, result.items.find(item => item.binding.packId === 'coronary-cad')!.binding].map(row => ({
    kind: 'created', reference: `PatientPackBinding/${row.bindingId}`, versionId: '1',
  })))
  expect(result.items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'adopted', evidence: [{ code: 'CLINIC-CARD-CAD', sourceVersion: '7' }] })
  const response = await world.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, { headers: { cookie: world.doctor.cookie } })
  const entry = diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(pack => pack.packId === 'coronary-cad')
  expect(entry).toMatchObject({ bindingSource: 'specialist-visit', activationReason: 'automatic-adoption', manualOverride: null })
  expect(entry?.outpatientSelection).toEqual({ state: 'adopted', actions: ['disable'], forAdvice: true })
  expect(entry?.manualOverrideNote).toBeUndefined()
})

it('W5-4e 进行中的门诊随长期入组确认、退出即时生成和撤回本次建议', async () => {
  const world = await open()
  const { patientId, caseId } = await startCase(world)
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const read = () => declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId })
  expect(read().items).toEqual([])
  expect((await world.confirm(patientId, confirmation(caseId))).status).toBe(200)
  const active = read()
  expect(active.items).toMatchObject([{ binding: { status: 'suggested', packId: 'coronary-cad',
    evidence: [{ sourceReference: `PatientPackBinding/${active.enrollments[0]!.bindingId}`, sourceVersion: '1' }] } }])
  world.assign(patientId)
  const { fingerprint } = exitImpactResponseSchema.parse(await (await world.preview(patientId)).json())
  expect((await world.exit(patientId, { packId: 'coronary-cad', expectedRevision: 1, fingerprint, reason: '患者转诊' })).status).toBe(200)
  expect(read()).toMatchObject({ items: [], enrollments: [{ status: 'exited' }] })
})

it('W5-4e 长期入组在新就诊仅建议当前版本，历史采用保持原版', async () => {
  const world = await open()
  const admin = await world.login('admin@demo.clinmesh.local')
  const install = async (version: string, revision: number) => {
    const base = artifactExamFixture({ version })
    const files = new Map(base.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [],
      applicability: { departmentCodes: ['GM'], specialtyClinicCodes: ['CLINIC-SYNTHETIC'] } })))
    await installAndEnableFixturePack(world.runtime, admin.cookie, assembleDiseasePackArtifact(files), revision)
  }
  await install('1.2.3', 0)
  world.runtime.database.driver.prepare("UPDATE outpatient_catalog SET code='CLINIC-SYNTHETIC',version=7 WHERE item_id='visit-general'").run()
  const { patientId, caseId } = await startCase(world)
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const read = (subjectId: string) => declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId, patientId })
  const first = read(caseId)
  expect(first.items).toMatchObject([{ binding: { status: 'adopted', packVersion: '1.2.3' } }])
  await install('1.2.4', 1)
  world.runtime.database.driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(caseId)
  const registrar = await world.login('registrar@demo.clinmesh.local')
  const catalog = registrationCatalogSchema.parse(await (await world.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar.cookie } })).json())
  const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  expect(generalDepartment).toBeDefined()
  expect(generalLocation).toBeDefined()
  const second = directIntakeResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId, departmentId: generalDepartment!.id, locationId: generalLocation!.id, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { [`Patient/${patientId}`]: '1' })).data
  expect(read(caseId)).toEqual(first)
  expect(read(second.caseId).enrollments).toEqual(first.enrollments)
  expect(read(second.caseId).items).toMatchObject([{ binding: { status: 'suggested', packVersion: '1.2.4',
    evidence: [{ sourceReference: `PatientPackBinding/${first.enrollments[0]!.bindingId}`, sourceVersion: '1' }] } }])
})

it('W5-4e 住院确诊回执可重放入组和采用影响，待出院时更正诊断保留自动采用并标记依据失效', async () => {
  const fixture = await createPciPaymentDrgFixture(await preparePciPaymentDrgFixture())
  try {
    const base = artifactExamFixture()
    const files = new Map(base.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [],
      applicability: { departmentCodes: ['medicine'], autoActivateOn: { confirmedDiagnosisCodePrefixes: ['I10'] } } })))
    await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), assembleDiseasePackArtifact(files))
    const changes = bindingEffects(fixture.runtime.commands)
    const stay = await fixture.admitSyntheticCase(['I10.x09'], 'bed-general-1')
    const actor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: await fixture.login('admin') }))).actor
    const port = fixture.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const bindings = port.readSubjectBindings!(actor, { subjectKind: 'inpatient', subjectId: stay.admissionId, patientId: stay.patientId })
    const expected = [bindings.enrollments[0]!, bindings.items.find(item => item.binding.packId === 'independent-exam')!.binding].map(row => ({
      kind: 'created', reference: `PatientPackBinding/${row.bindingId}`, versionId: '1',
    }))
    expect(stay.diagnosis.effects.filter(effect => effect.reference.startsWith('PatientPackBinding/'))).toEqual(expected)
    expect(changes).toEqual(expected)
    expect(await stay.replayDiagnosis()).toEqual(stay.diagnosis)
    expect(changes).toEqual(expected)
    const audits = new AuditQuery(fixture.runtime.database)
    for (const effect of expected) {
      expect(audits.completedReceiptsForEffect(actor, 'inpatient.diagnosis.confirm', effect.reference))
        .toMatchObject([{ auditId: stay.diagnosis.auditId, response: { effects: stay.diagnosis.effects } }])
    }
    const read = async () => (await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema))
      .packs.find(pack => pack.packId === 'independent-exam')
    expect(await read()).toMatchObject({ bindingStatus: 'adopted', bindingSource: 'confirmed-diagnosis' })
    const issued = await parsePciResponse(inpatientDischargeResponseSchema, await fixture.request('inpatient-doctor', `${stay.path}/discharge/issue`, {
      encounterVersion: stay.encounterVersion, reason: '合成病例治疗完成',
    }))
    expect(issued.data.admission.status).toBe('discharge-pending')
    expect((await read())?.reviewReason).toBeUndefined()
    await parsePciResponse(inpatientFullClinicalResponseSchema, await fixture.request('inpatient-doctor', `${stay.path}/diagnoses/confirm`, {
      encounterVersion: issued.data.admission.versionId, expectedRevision: 1,
      entries: [{ catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I50.900', role: 'primary', admissionCondition: '1' }],
    }))
    expect(await read()).toMatchObject({ bindingStatus: 'adopted', bindingSource: 'confirmed-diagnosis', reviewReason: 'source-invalid' })
  } finally { await fixture.close() }
})

it('W5-4e 已安装的住院包仅在实际完成 PCI 后采用', async () => {
  const fixture = await createPciPaymentDrgFixture(await preparePciPaymentDrgFixture())
  try {
    const base = artifactExamFixture()
    const files = new Map(base.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [],
      applicability: { departmentCodes: ['medicine'], autoActivateOn: { completedProcedureCodePrefixes: ['36.07'] } } })))
    const cookie = await fixture.login('admin')
    await installAndEnableFixturePack(fixture.runtime, cookie, assembleDiseasePackArtifact(files))
    const stay = await fixture.preparePciAdmission()
    const actor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
    const port = fixture.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const read = () => port.readSubjectBindings!(actor, { subjectKind: 'inpatient', subjectId: stay.admissionId, patientId: stay.patientId })
    expect(read().enrollments).toEqual([])
    const changes = bindingEffects(fixture.runtime.commands)
    const execution = await fixture.executePci(stay)
    expect(changes).toEqual([read().enrollments[0]!, read().items.find(item => item.binding.packId === 'independent-exam')!.binding].map(row => ({
      kind: 'created', reference: `PatientPackBinding/${row.bindingId}`, versionId: '1',
    })))
    expect(read().enrollments).toMatchObject([{ status: 'active', sourceKind: 'performed-procedure' }])
    expect(read().items.find(item => item.binding.packId === 'independent-exam')?.binding).toMatchObject({ status: 'adopted', evidence: [{ code: '36.0700', sourceReference: `Procedure/${execution.id}` }] })
  } finally { await fixture.close() }
})

it('W5-4e 医院入组在原事务保存退出提示，补扫不增加修订', async () => {
  const gate = barrier()
  const world = await open(undefined, () => gate.promise)
  const admin = await world.login('admin@demo.clinmesh.local')
  const base = artifactExamFixture({ exitCondition: { kind: 'not', node: { kind: 'fact', category: 'laboratory', itemCodes: ['13457-7'], presence: 'present', requireEligible: true } } })
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [],
    applicability: { departmentCodes: ['GM'], autoActivateOn: { hospitalEnrollmentTags: ['synthetic-exit'] } } })))
  await installAndEnableFixturePack(world.runtime, admin.cookie, assembleDiseasePackArtifact(files))
  const { patientId, encounterId, caseId, identifier } = await startCase(world)
  const { workspaceId, epoch } = world.doctor.actor
  const result = await world.runtime.inboundReliability.ingestRawMessage({
    workspaceId, epoch, portKey: 'patient-encounter-feed', sourceSystem: 'synthetic-empi', sourceMessageId: randomUUID(),
    rawPayload: JSON.stringify({ sourceSystem: 'synthetic-empi', eventType: 'encounter-updated', externalPatientId: identifier, externalEncounterId: encounterId,
      patientIdentifierSystem: 'https://caizongyuan.github.io/clinmesh/fhir/synthetic-patient-id',
      hospitalEnrollment: { tag: 'synthetic-exit', sourceRecordId: 'exit', sourceVersion: 1, status: 'active', effectiveAt: '2020-01-01T00:00:00.000Z' } }),
  })
  expect(result.outcome).toBe('accepted')
  const read = (current: typeof world) => current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .readSubjectBindings!(current.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId }).items
  const initial = read(world)
  expect(initial).toMatchObject([{ binding: { status: 'adopted', revision: 1, review: { reason: 'exit-condition', sourceReference: `Ledger/${caseId}`, sourceVersion: expect.stringMatching(/^[a-f0-9]{64}$/) } } }])
  gate.resolve()
  await gate.promise
  await runtimes.pop()!.close()
  expect(read(await open(world.root))).toEqual(initial)
})

it('W5-4e 医院入组只接受匹配的就诊，撤销后保留长期决定并拒绝乱序来源', async () => {
  const world = await open()
  const { patientId, encounterId, caseId, identifier } = await startCase(world)
  const changes = bindingEffects(world.runtime.commands)
  const { workspaceId, epoch } = world.doctor.actor
  const send = (sourceVersion?: number, status = 'active', externalPatientId = identifier, sourceRecordId = 'synthetic-record', eventType = 'encounter-updated') => world.runtime.inboundReliability.ingestRawMessage({
    workspaceId, epoch, portKey: 'patient-encounter-feed', sourceSystem: 'synthetic-empi', sourceMessageId: randomUUID(),
    rawPayload: JSON.stringify({ sourceSystem: 'synthetic-empi', eventType, externalPatientId, externalEncounterId: encounterId,
      patientIdentifierSystem: externalPatientId === patientId ? undefined : 'https://caizongyuan.github.io/clinmesh/fhir/synthetic-patient-id',
      hospitalEnrollment: sourceVersion === undefined ? undefined : { tag: 'cad-chronic-management', sourceRecordId, sourceVersion, status, effectiveAt: '2020-01-01T00:00:00.000Z' } }),
  })
  const read = async () => readPatientPackBindingsResponseSchema.parse(await (await world.read(patientId)).json()).items
  expect((await send()).outcome).toBe('accepted')
  expect((await send(1, 'active', 'other-patient')).outcome).toBe('dead-lettered')
  expect((await send(1, 'active', patientId)).outcome).toBe('dead-lettered')
  expect((await send(10, 'expired', identifier, 'expired-first')).outcome).toBe('accepted')
  expect((await send(9, 'active', identifier, 'expired-first')).outcome).toBe('ignored-stale')
  expect((await send(1, 'active', identifier, 'cancelled', 'encounter-cancelled')).outcome).toBe('dead-lettered')
  expect(await read()).toEqual([])
  expect((await send(2)).outcome).toBe('accepted')
  expect(await read()).toMatchObject([{ sourceKind: 'hospital-enrollment', status: 'active', activatedByActorId: 'actor-system-background' }])
  expect((await send(2)).outcome).toBe('duplicate')
  expect((await send(2, 'revoked')).outcome).toBe('dead-lettered')
  expect((await send(4, 'revoked')).outcome).toBe('accepted')
  expect((await send(3)).outcome).toBe('ignored-stale')
  const encounter = world.runtime.fhir.read(world.doctor.actor, 'Encounter', encounterId)
  world.runtime.fhir.update(world.doctor.actor, { ...encounter, status: 'completed' }, encounter.meta!.versionId!)
  expect((await send(2)).outcome).toBe('ignored-stale')
  expect((await send(4, 'revoked')).outcome).toBe('duplicate')
  expect((await send(4)).deadLetter?.failureKind).toBe('idempotency-conflict')
  expect((await send(5)).deadLetter?.failureKind).toBe('patient-unmatched')
  expect(await read()).toMatchObject([{ status: 'active', revision: 1 }])
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const subject = declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId }).items.find(item => item.binding.packId === 'coronary-cad')!.binding
  expect(changes).toEqual([
    { kind: 'created', reference: `PatientPackBinding/${(await read())[0]!.bindingId}`, versionId: '1' },
    { kind: 'created', reference: `PatientPackBinding/${subject.bindingId}`, versionId: '1' },
    { kind: 'updated', reference: `PatientPackBinding/${subject.bindingId}`, versionId: '2' },
  ])
  expect(declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId }).items).toContainEqual(expect.objectContaining({ binding: expect.objectContaining({ status: 'adopted', review: expect.objectContaining({ reason: 'hospital-revoked' }) }) }))
})

it('疑似主诊断和已排除次诊断不构成专病正式入组证据', async () => {
  const world = await open()
  const { patientId, encounterId, encounterVersion } = await startCase(world, '胸痛')
  const path = `/api/his/v1/encounters/${encounterId}/diagnosis`
  const expectedVersions = { [`Encounter/${encounterId}`]: encounterVersion }
  const draft = await world.runtime.app.request(`${path}/draft`, {
    method: 'PUT', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion: 0, entries: [
      { catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'unconfirmed' },
      { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'secondary', verificationStatus: 'refuted' },
    ] } }),
  })
  expect(draft.status, await draft.clone().text()).toBe(200)
  confirmDiagnosisResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', `${path}/actions/confirm`, { expectedDraftVersion: 1 }, expectedVersions))
  expect(readPatientPackBindingsResponseSchema.parse(await (await world.read(patientId)).json()).items).toEqual([])
})

it('W5-4e 门诊诊断草稿不入组，确诊后锁版，更正诊断时旧复查晚到也只标记复查', async () => {
  const gates: ReturnType<typeof barrier>[] = []
  const world = await open(undefined, () => {
    const gate = barrier()
    gates.push(gate)
    return gate.promise
  })
  const { patientId, caseId, encounterId, encounterVersion } = await startCase(world, '胸痛')
  const path = `/api/his/v1/encounters/${encounterId}/diagnosis`
  const expectedVersions = { [`Encounter/${encounterId}`]: encounterVersion }
  const draft = await world.runtime.app.request(`${path}/draft`, {
    method: 'PUT', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion: 0, entries: [{ catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' }] } }),
  })
  expect(draft.status, await draft.clone().text()).toBe(200)
  const read = async () => readPatientPackBindingsResponseSchema.parse(await (await world.read(patientId)).json()).items
  expect(await read()).toEqual([])
  const changes = bindingEffects(world.runtime.commands)
  const confirmed = confirmDiagnosisResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', `${path}/actions/confirm`, { expectedDraftVersion: diagnosisDraftResponseSchema.parse(await draft.json()).data.draftVersion }, expectedVersions)).data
  expect(await read()).toMatchObject([{ sourceKind: 'confirmed-diagnosis', status: 'active', packVersion: null, revision: 1 }])
  const ledger = clinicalFactLedgerSchema.parse(await (await world.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, {
    headers: { cookie: world.doctor.cookie, 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
  })).json())
  const factVersions = ledger.facts.map(({ factId, provenance, presence, eligibleForScoringAndRedLine, relation }) => [
    factId, provenance.recordType, provenance.recordId, provenance.recordVersion, presence, eligibleForScoringAndRedLine, relation.supersededByFactId,
  ])
  const factVersion = createHash('sha256').update(JSON.stringify(factVersions.sort())).digest('hex')
  const stages = (active: typeof world) => active.runtime.database.driver.prepare(`
    SELECT audit_id, from_stage_id, to_stage_id FROM disease_pack_stage_audit
    WHERE workspace_id=? AND epoch=? AND subject_kind='outpatient' AND subject_id=? AND pack_id='coronary-cad'
  `).all(active.doctor.actor.workspaceId, active.doctor.actor.epoch, caseId)
  const initialStages = stages(world)
  expect(initialStages).toEqual([{ audit_id: expect.stringMatching(new RegExp(`^stage:[a-f0-9]{64}:${factVersion}$`)), from_stage_id: null, to_stage_id: 'initial-visit' }])
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  expect(declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId }).items).toContainEqual(expect.objectContaining({ binding: expect.objectContaining({ status: 'adopted', sourceKind: 'confirmed-diagnosis', packVersion: expect.any(String) }) }))
  const revisedVersions = { [`Encounter/${encounterId}`]: confirmed.encounterVersion }
  const revised = await world.runtime.app.request(`${path}/draft`, {
    method: 'PUT', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ expectedVersions: revisedVersions, input: { expectedDraftVersion: confirmed.diagnosisVersion, entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary' }] } }),
  })
  expect(revised.status, await revised.clone().text()).toBe(200)
  const corrected = confirmDiagnosisResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', `${path}/actions/confirm`, { expectedDraftVersion: diagnosisDraftResponseSchema.parse(await revised.json()).data.draftVersion }, revisedVersions)).data
  expect(gates.length).toBeGreaterThan(1)
  for (const gate of gates.reverse()) {
    gate.resolve()
    await gate.promise
  }
  const result = declarations.readSubjectBindings!(world.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId })
  expect(result.enrollments).toMatchObject([{ status: 'active', revision: 1 }])
  expect(result.items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'adopted', revision: 2, review: { reason: 'source-invalid' } })
  const previous = result.items.find(item => item.binding.packId === 'coronary-cad')!.binding
  expect(changes).toEqual([result.enrollments[0]!, previous].map(row => ({ kind: 'created', reference: `PatientPackBinding/${row.bindingId}`, versionId: '1' })))
  const latestVersions = { [`Encounter/${encounterId}`]: corrected.encounterVersion }
  const latestDraft = await world.runtime.app.request(`${path}/draft`, {
    method: 'PUT', headers: { cookie: world.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': world.doctor.actor.practitionerRoleId! },
    body: JSON.stringify({ expectedVersions: latestVersions, input: { expectedDraftVersion: corrected.diagnosisVersion, entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary' }] } }),
  })
  expect(latestDraft.status, await latestDraft.clone().text()).toBe(200)
  await world.post('doctor@demo.clinmesh.local', `${path}/actions/confirm`, { expectedDraftVersion: diagnosisDraftResponseSchema.parse(await latestDraft.json()).data.draftVersion }, latestVersions)
  for (const gate of gates.reverse()) {
    gate.resolve()
    await gate.promise
  }
  const current = (active: typeof world) => active.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .readSubjectBindings!(active.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId }).items.find(item => item.binding.packId === 'coronary-cad')!.binding
  const updated = current(world)
  expect(updated).toMatchObject({ bindingId: previous.bindingId, status: 'adopted', revision: 3, review: { reason: 'source-invalid', sourceReference: `Ledger/${caseId}`, sourceVersion: expect.stringMatching(/^[a-f0-9]{64}$/) } })
  expect(updated.review!.sourceVersion).not.toBe(previous.review!.sourceVersion)
  await runtimes.pop()!.close()
  const restarted = await open(world.root)
  expect(current(restarted)).toEqual(updated)
  expect(stages(restarted)).toEqual(initialStages)
})
function openLegacyDatabase(capturedRoot: string, root: string) {
  const migrations = join(root, 'migrations')
  cpSync(new URL('../drizzle', import.meta.url), migrations, { recursive: true, filter: path => !path.endsWith('.sql') || path.split('/').at(-1)! < '0173_' })
  cpSync(join(capturedRoot, 'disease-pack-artifacts'), join(root, 'disease-pack-artifacts'), { recursive: true })
  const database = openClinMeshDatabase({ databasePath: join(root, 'main.sqlite'), busyTimeoutMs: 5000 })
  const { driver } = database
  try {
    applyMigrations(database, migrations)
    driver.exec('DROP TABLE disease_pack_registry_activation')
    driver.pragma('foreign_keys = OFF')
    driver.prepare('ATTACH DATABASE ? AS captured').run(join(capturedRoot, 'main.sqlite'))
    const tables = z.array(z.object({ name: z.string().regex(/^\w+$/) })).parse(driver.prepare(`SELECT name FROM main.sqlite_schema
      WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_migration','clinical_prompt_card_snapshot')
      AND name IN (SELECT name FROM captured.sqlite_schema WHERE type='table') ORDER BY rowid`).all())
    const columnsSchema = z.array(z.object({ name: z.string().regex(/^\w+$/) }))
    driver.transaction(() => {
      for (const { name } of tables) {
        const columns = columnsSchema.parse(driver.prepare(`PRAGMA main.table_info("${name}")`).all())
          .map(column => `"${column.name}"`).join(',')
        const filter = name === 'runtime_metadata' ? "WHERE key!='clinical-evidence.subject-conversion.v1'" : ''
        driver.exec(`INSERT OR REPLACE INTO main."${name}" (${columns}) SELECT ${columns} FROM captured."${name}" ${filter}`)
      }
    })()
    driver.exec('DETACH DATABASE captured')
    driver.pragma('foreign_keys = ON')
    expect(driver.pragma('foreign_key_check')).toEqual([])
    return database
  } catch (error) { database.close(); throw error }
}

it('旧病例转换失败保留来源，修复后按科室与医生独立锁版，重启和恢复均可重读', async () => {
  const world = await open()
  const { runtime, doctor } = world
  const { patientId, caseId } = await startCase(world)
  const cookie = await selectAdditionalDoctorRole(runtime, 'Synthetic-Password-Aa1!')
  const other = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const { workspaceId, epoch } = doctor.actor
  const { driver } = runtime.database
  const catalog = registrationCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: (await world.login('registrar@demo.clinmesh.local')).cookie } })).json())
  const departmentId = 'department-868'
  runtime.fhir.create(doctor.actor, { resourceType: 'Organization', id: departmentId, active: true, name: '合成第二科室', partOf: { reference: `Organization/${doctor.actor.organizationId}` } })
  driver.prepare(`INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES (?,?,?,'department','other-868','合成第二科室','Synthetic')`).run(workspaceId, epoch, departmentId)
  driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(caseId)
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  expect(generalLocation).toBeDefined()
  const second = directIntakeResponseSchema.parse(await world.post('doctor@demo.clinmesh.local', '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId, departmentId, locationId: generalLocation!.id, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { [`Patient/${patientId}`]: '1' })).data
  const time = '2026-01-01T00:00:00.000Z'
  const packId = 'coronary-cad'
  const packVersion = '2026-12-11.r1'
  await runtime.close()
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-868-legacy-'))
  roots.push(root)
  const legacy = openLegacyDatabase(world.root, root)
  const { databasePath } = legacy
  const commands = new CommandExecutor(legacy, new FhirRepository(legacy), {
    businessClock: createBusinessClock({ mode: 'wall', now: () => new Date('2026-08-24T01:00:00Z') }),
  })
  const ids = [caseId, second.caseId]
  for (const subjectId of ids) {
    const actor = subjectId === caseId ? doctor.actor : other
    commands.auditRead(actor, 'disease-pack.exit', { subjectKind: 'outpatient', subjectId, packId, exitCriterionId: 'rule-out', exitReasonZh: '合成排除' }, 'success')
    const auditId = new AuditQuery(legacy).findLatestAuditIdByOperation(actor, 'disease-pack.exit')!
    legacy.driver.prepare(`INSERT INTO disease_pack_exit_state VALUES (?,?,'outpatient',?,?,'exited','rule-out','合成排除','["fact-868"]',?,1,?,NULL,NULL)`).run(workspaceId, epoch, subjectId, packId, auditId, time)
  }
  const originalKey = randomUUID()
  const receipt = enableLegacyPack(legacy, commands, other, { kind: 'outpatient', id: second.caseId, key: originalKey, expectedVersion: 3, note: '本次采用' })
  const { contentHash } = z.object({ contentHash: z.string() }).parse(legacy.driver.prepare('SELECT content_hash AS contentHash FROM disease_pack_version WHERE pack_id=? AND pack_version=?').get(packId, packVersion))
  legacy.close()
  const archive = join(root, 'disease-pack-artifacts', 'disease-packs', `${contentHash}.tar.gz`)
  const originalArchive = readFileSync(archive)
  writeFileSync(archive, 'synthetic-corruption')
  const repair = async (reason: RegExp, fix: (db: typeof driver) => void) => {
    await expect(open(root).then(() => 'unexpected success')).rejects.toThrow(reason)
    const db = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
    try {
      expect(db.driver.prepare('SELECT * FROM disease_pack_exit_state').all()).toHaveLength(2)
      expect(db.driver.prepare('SELECT * FROM disease_pack_activation_override').all()).toHaveLength(1)
      expect(db.driver.prepare('SELECT * FROM patient_pack_binding').all()).toEqual([])
      expect(new WorkspaceRepository(db).readRuntimeMetadata('clinical-evidence.subject-conversion.v1')).toBeUndefined()
      fix(db.driver)
    } finally { db.close() }
  }
  await repair(/归档/, () => writeFileSync(archive, originalArchive))
  await repair(/唯一可证明/, db => {
    const snapshot = db.prepare(`INSERT INTO clinical_prompt_card_snapshot VALUES (?,?,'outpatient',?,'encounter',?,'encounter-open',?,?,NULL,'display','[]','{}',?,?)`)
    snapshot.run(workspaceId, epoch, caseId, 'snapshot', packId, packVersion, time, '2025-12-31T00:00:00.000Z')
    snapshot.run(workspaceId, epoch, second.caseId, 'old', packId, 'older-version', time, time)
  })
  await repair(/唯一可证明/, db => {
    db.prepare("UPDATE clinical_prompt_card_snapshot SET created_as_of=? WHERE card_id='snapshot'").run(time)
    db.prepare(`INSERT INTO clinical_prompt_card_snapshot VALUES (?,?,'outpatient',?,'encounter','conflict','encounter-open',?,'another-version',NULL,'display','[]','{}',?,?)`).run(workspaceId, epoch, caseId, packId, time, time)
  })
  await repair(/唯一可证明/, db => db.exec("DELETE FROM clinical_prompt_card_snapshot WHERE card_id='conflict'; UPDATE disease_pack_activation_override SET updated_by_actor_id='missing'"))
  await repair(/署名/, db => {
    db.prepare('UPDATE disease_pack_activation_override SET updated_by_actor_id=?').run(other.actorId)
    db.prepare("UPDATE disease_pack_exit_state SET re_enabled_by_actor_id=? WHERE status='re-enabled'").run(doctor.actor.actorId)
  })
  await repair(/重新启用/, db => {
    db.prepare("UPDATE disease_pack_exit_state SET re_enabled_by_actor_id=? WHERE status='re-enabled'").run(other.actorId)
    db.exec("UPDATE disease_pack_activation_override SET updated_at='2027-01-01T00:00:00.000Z'")
  })
  await repair(/开关/, db => {
    db.exec("UPDATE disease_pack_activation_override SET updated_at=(SELECT re_enabled_at FROM disease_pack_exit_state WHERE status='re-enabled')")
    db.prepare(`UPDATE action_trace SET effect_json=json_set(effect_json,'$[0].reference','DiseasePackActivation/outpatient:another:coronary-cad') WHERE request_id=?`).run(receipt.requestId)
  })
  await repair(/回执/, db => {
    db.prepare('UPDATE action_trace SET effect_json=? WHERE request_id=?').run(JSON.stringify(receipt.effects), receipt.requestId)
    db.exec(`CREATE TRIGGER reject_conversion BEFORE INSERT ON runtime_metadata WHEN NEW.key='clinical-evidence.subject-conversion.v1' BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END`)
  })
  await repair(/synthetic interruption/, db => db.exec('DROP TRIGGER reject_conversion'))
  const converted = await open(root)
  const replay = await converted.runtime.app.request(`/api/his/v1/outpatient/cases/${second.caseId}/disease-packs/${packId}/toggle`, {
    method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': originalKey, 'x-clinmesh-practitioner-role': other.practitionerRoleId! },
    body: JSON.stringify({ input: { expectedVersion: 3, overrideMode: 'enabled', note: '本次采用' } }),
  })
  expect(await replay.json()).toEqual(receipt)
  const database = converted.runtime.database
  const check = async (current: typeof world) => {
    const key = { patientId, subjectKind: 'outpatient' as const, subjectId: second.caseId }
    const port = current.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const changes = () => current.runtime.database.driver.prepare('SELECT total_changes() AS changes').get()
    const before = changes()
    for (const subjectId of ids) {
      const result = port.readSubjectBindings!(current.doctor.actor, { ...key, subjectId })
      expect(result.enrollments).toEqual([])
      expect(result.items).toMatchObject([{ binding: { subjectId, packVersion, status: subjectId === caseId ? 'disabled' : 'adopted',
        updatedByActorId: subjectId === caseId ? doctor.actor.actorId : other.actorId, evidence: [{ matchedFactIds: ['fact-868'] }] } }])
    }
    expect(changes()).toEqual(before)
    expect(await readSubjectCli(current.runtime, current.doctor, key)).toMatchObject({ items: [{ packVersion, status: 'adopted', revision: 4 }] })
    const response = await current.runtime.app.request(`/api/his/v1/outpatient/cases/${second.caseId}/disease-packs`, { headers: { cookie: current.doctor.cookie } })
    expect(diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(row => row.packId === packId)).toMatchObject({ version: packVersion, manualOverrideNote: '本次采用', bindingStatus: 'adopted' })
  }
  await check(converted)
  expect(database.driver.prepare(`SELECT json_extract(legacy_provenance_json,'$.exit.exit_summary_delivered') AS delivered, json_extract(legacy_provenance_json,'$.override.version') AS revision FROM patient_pack_binding WHERE subject_id=?`).get(second.caseId)).toEqual({ delivered: 1, revision: 4 })
  const backupPath = join(root, 'backup.sqlite')
  const backup = await backupDatabase(database, backupPath)
  const restoredRoot = mkdtempSync(join(tmpdir(), 'clinmesh-868-restore-'))
  roots.push(restoredRoot)
  const destinationPath = join(restoredRoot, 'main.sqlite')
  await restoreDatabase({ authorityDatabasePath: databasePath, backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  cpSync(join(root, 'disease-pack-artifacts'), join(restoredRoot, 'disease-pack-artifacts'), { recursive: true })
  const restored = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
  try {
    expect(canonicalStateHash(restored)).toBe(backup.canonicalStateHash)
    expect(restored.driver.pragma('foreign_key_check')).toEqual([])
  } finally { restored.close() }
  await check(await open(restoredRoot))
  await converted.runtime.close()
  await check(await open(root))
}, 60_000)

it('入组路径拒绝超长患者编号和正文覆盖路径', async () => {
  const w = await open()
  const id = 'p'.repeat(129)
  const body = confirmation('case')
  for (const response of [await w.read(id), await w.confirm(id, body), await w.confirm('patient', { ...body, patientId: 'other' })]) {
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  }
}, 60_000)

it('拒绝空依据及触发器与依据不对应的建议读取和确认', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  for (const bad of [{ basis: [] }, { matchedTriggerIds: [...candidate.matchedTriggerIds, 'missing'] }, { basis: [...candidate.basis, { ...candidate.basis[0], triggerId: 'other' }] }]) {
    const evidence = JSON.stringify([{ kind: 'trigger-suggestion', candidate: { ...candidate, ...bad } }])
    const actor = w.doctor.actor
    w.runtime.database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,created_by_actor_id,updated_by_actor_id,created_at,updated_at)
      VALUES (?,?,'bad','enrollment',?,'coronary-cad','suggested','trigger-suggestion',?,1,?,?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run(actor.workspaceId, actor.epoch, patientId, evidence, actor.actorId, actor.actorId)
    for (const response of [await w.read(patientId), await w.confirm(patientId, confirmation(caseId, 1))]) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(w.runtime.database.driver.prepare("DELETE FROM patient_pack_binding WHERE binding_id='bad' AND revision=1 AND status='suggested'").run().changes).toBe(1)
  }
}, 60_000)

it('计划 owning 事务回滚不留下采用，选择必须引用同主体已采用声明', async () => {
  const w = await open()
  const { patientId } = await startCase(w)
  const port = w.runtime.moduleHost.ports.resolve(SUBJECT_PACK_TRANSACTION_PORT)
  const declarations = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const actor = w.doctor.actor
  const key = { patientId, subjectKind: 'care-plan' as const, subjectId: 'test-plan' }
  const identity = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
  const owner = { resolveForSignature: () => ({ patientId, scope: { kind: 'hospital' as const } }) }
  const apply = (declarationId: string) => port.adoptInTransaction(actor, { ...key, ...identity, expectedRevision: 0, reason: '合成签批' }, owner, {
    'follow-up.lipids': { ...identity, section: 'followUpProtocols', declarationId },
  })
  const read = (subjectId = key.subjectId) => declarations.readSubjectBindings!(actor, { ...key, subjectId })
  const id = 'cad-secondary-prevention-followup'
  expect(() => apply(id)).toThrow()
  expect(() => w.runtime.commands.runInTransaction(() => apply('nonexistent'))).toThrow()
  expect(() => w.runtime.commands.runInTransaction(() => { apply(id); throw new Error('签批失败') })).toThrow('签批失败')
  expect(read().items).toEqual([])
  w.runtime.commands.runInTransaction(() => apply(id))
  expect(read()).toMatchObject({ enrollments: [], items: [{ binding: { ...identity, decisionChoices: { 'follow-up.lipids': { declarationId: id } } } }] })
  expect(read('another-plan').items).toEqual([])
}, 60_000)

it('主体采用锁版、停用与长期入组独立，旧修订拒绝而原键恢复', async () => {
  const w = await open()
  const { patientId, caseId } = await startCase(w)
  const base = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
  const headers = { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }
  const body = { subjectKind: 'outpatient', subjectId: caseId, packId: 'coronary-cad', packVersion: '2026-12-11.r1', expectedRevision: 1, reason: '本次评估' }
  const write = (action: string, input = body, key: string = randomUUID()) => w.runtime.app.request(`${base}/${action}`, { method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ input }) })
  const reject = async (response: Response, status: number, code: string) => {
    expect(response.status).toBe(status)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe(code)
  }
  const confirmed = await w.confirm(patientId, confirmation(caseId))
  expect(confirmed.status).toBe(200)
  const enrollment = confirmPatientPackBindingResponseSchema.parse(await confirmed.json()).data.binding
  const before = readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())
  expect(before.items).toEqual([enrollment])
  const suggested = await w.runtime.app.request(`${base}/subjects/outpatient/${caseId}`, { headers })
  expect(subjectPackReadResponseSchema.parse(await suggested.json()).items).toMatchObject([{ status: 'suggested', revision: 1 }])
  const adopted = await write('adopt', body, 'original-867')
  expect(adopted.status, await adopted.clone().text()).toBe(200)
  const receipt = subjectPackWriteResponseSchema.parse(await adopted.json())
  expect(receipt).toMatchObject({ data: { binding: { status: 'adopted', revision: 2, packVersion: body.packVersion } } })
  await reject(await write('disable'), 409, 'PACK_BINDING_REV_CONFLICT')
  const disabledPack = await write('disable', { ...body, expectedRevision: 2 })
  expect(disabledPack.status).toBe(200)
  expect(subjectPackWriteResponseSchema.parse(await disabledPack.json()).data.binding.status).toBe('disabled')
  expect(subjectPackWriteResponseSchema.parse(await (await write('adopt', body, 'original-867')).json())).toEqual(receipt)
  const read = await w.runtime.app.request(`${base}/subjects/outpatient/${caseId}`, { headers })
  expect(subjectPackReadResponseSchema.parse(await read.json())).toMatchObject({ patientId, items: [{ subjectId: caseId, status: 'disabled', revision: 3, packVersion: body.packVersion }] })
  const packsPath = `/api/his/v1/outpatient/cases/${caseId}/disease-packs`
  const load = async () => diseasePackRuntimeBundleSchema.parse(await (await w.runtime.app.request(packsPath, { headers })).json()).packs.find(pack => pack.packId === body.packId)
  expect(await load()).toMatchObject({ manualOverride: 'disabled', manualOverrideVersion: 3, activationStatus: 'inactive', currentStageId: null })
  for (const suffix of ['tasks/pci-preop-guideline-advice/readiness', 'tasks/pci-preop-guideline-advice/facts', 'knowledge']) {
    await reject(await w.runtime.app.request(`${packsPath}/${body.packId}/${suffix}`, { headers }), 404, 'DISEASE_PACK_NOT_FOUND')
  }
  const togglePack = (expectedVersion?: number, key: string = randomUUID()) => w.runtime.app.request(`${packsPath}/${body.packId}/toggle`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ overrideMode: 'auto', expectedVersion }),
  })
  for (const expectedVersion of [undefined, 1, 2]) {
    await reject(await togglePack(expectedVersion), 409, 'PACK_BINDING_REV_CONFLICT')
  }
  const toggleKey = randomUUID()
  const toggle = await togglePack(3, toggleKey)
  expect(toggle.status, await toggle.clone().text()).toBe(200)
  const original = diseasePackToggleResponseSchema.parse(await toggle.json())
  expect(original.data).toMatchObject({ manualOverrideVersion: 4, bindingStatus: 'suggested' })
  expect(await load()).toMatchObject({ manualOverride: null, manualOverrideVersion: 4, activationStatus: 'inactive', currentStageId: null, stages: [], readinessTasks: [] })
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())).toEqual(before)
  for (const extra of [{ subjectKind: 'care-plan' }, { subjectKind: 'diagnostic-closure' }, { subjectKind: 'patient' }]) {
    await reject(await write('adopt', { ...body, ...extra }), 422, 'PACK_BINDING_SUBJECT_MISMATCH')
  }
  const forged = { ...body, departmentCode: 'forged' }
  await reject(await write('adopt', forged), 400, 'INVALID_INPUT')
  const draft = () => w.runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/order-set-drafts?templateId=chest-pain-stat-workup`, { headers })
  await reject(await draft(), 409, 'WORKFLOW_CONFLICT')
  const readopt = await write('adopt', { ...body, expectedRevision: 4 })
  expect(readopt.status).toBe(200)
  expect(subjectPackWriteResponseSchema.parse(await readopt.json()).data.binding.revision).toBe(5)
  const currentReplay = await togglePack(3, toggleKey)
  expect(currentReplay.status).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await currentReplay.json())).toEqual(original)
  const legacyHash = commandRequestHash({ context: w.doctor.actor, expectedVersions: {}, operation: 'doctor.case.disease-packs.toggle',
    input: { caseId, packId: body.packId, overrideMode: 'auto' } })
  const { bindingStatus: _status, ...legacyData } = original.data
  const legacy = {
    ...original, data: { ...legacyData, manualOverrideVersion: 0 },
    effects: [{ kind: 'updated', reference: `DiseasePackActivation/outpatient:${caseId}:${body.packId}`, versionId: '0' }],
  }
  expect(w.runtime.database.driver.prepare('UPDATE command_receipt SET request_hash=?, response_json=? WHERE idempotency_key=?')
    .run(legacyHash, JSON.stringify(legacy), toggleKey).changes).toBe(1)
  const replay = await togglePack(undefined, toggleKey)
  expect(replay.status).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await replay.json())).toEqual(legacy)
  expect(await load()).toMatchObject({ manualOverrideVersion: 5, bindingStatus: 'adopted' })
  const generated = await draft()
  expect(generated.status).toBe(200)
  const bundle = orderSetDraftBundleSchema.parse(await generated.json())
  expect(bundle.drafts.map(row => row.template.id)).toEqual(['chest-pain-stat-workup'])
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
    method: 'POST', headers: { ...headers, cookie: admin.cookie, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! },
    body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
  })
  expect(disabled.status).toBe(200)
  adminDiseasePackEnablementResponseSchema.parse(await disabled.json())
  expect(await load()).toMatchObject({ bindingStatus: 'adopted', version: body.packVersion })
  await reject(await w.confirm(patientId, confirmation(caseId, 1)), 404, 'DISEASE_PACK_NOT_FOUND')
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(patientId)).json())).toEqual(before)
}, 60_000)

function confirmation(caseId: string, expectedRevision = 0) {
  return { packId: 'coronary-cad', responsibility: { kind: 'outpatient', id: caseId }, expectedRevision, reason: '医生评估需长期冠心病管理', evidence: [{ kind: 'clinician-assessment', note: '已核对病史及本次诊疗资料' }] }
}

it('具备患者责任的非人类医生也不能首次执行退出命令', async () => {
  const work = await open()
  const { patientId, caseId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  work.assign(patientId)
  const { commands, database, fhir, diseasePacks, clinicalEvidence, moduleHost } = work.runtime
  const service = new PatientPackBindingService({
    commands, repository: new PatientPackBindingRepository(database), fhir, diseasePacks, factLedger: clinicalEvidence.factLedger,
    planImpact: () => moduleHost.ports.resolve(PACK_BINDING_PLAN_IMPACT_PORT),
    access: () => moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT),
    careTeam: () => moduleHost.ports.resolve(CARE_TEAM_SERVICE_PORT),
    declarations: () => moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT),
    outpatient: () => undefined, inpatient: () => undefined, organizationPacks: () => [], now: () => '2026-12-12T00:00:00Z',
  })
  const agent = { ...work.doctor.actor, actorKind: 'agent' as const }
  const { packId, revision, fingerprint } = service.exitImpact(agent, patientId, 'coronary-cad')
  expect(() => service.exit(agent, patientId, { packId, expectedRevision: revision, fingerprint, reason: '患者转诊' }, randomUUID()))
    .toThrowError(expect.objectContaining({ code: 'ROLE_NOT_ALLOWED' }))
  expect(service.read(work.doctor.actor, patientId).items).toMatchObject([{ status: 'active', revision }])
})

it.each(['相同', '冲突'])('W4-8a 指定单份套餐和查询全部套餐按返回范围去重并筛查跨包参数%s', async scenario => {
  const world = await open()
  const { caseId, patientId } = await startCase(world)
  const { cookie, actor } = world.doctor
  const headers = { cookie, 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }
  const packs = world.runtime.diseasePacks
  const summary = packs.activeRuntimeSummaryForSubject(actor, { id: caseId, kind: 'outpatient', patientId }, '2026-12-12T00:00:00Z')
  const coronary = summary.registry.getEffective('coronary-cad')
  const renal = summary.registry.getEffective('t2dm-renal-care')
  const original = coronary.pack.orderSets!.find(template => template.id === 'chest-pain-stat-workup')!
  const alternative = structuredClone(original)
  alternative.id = 'synthetic-workup'
  const option = alternative.items[0]!.options![0]!
  if (option.kind !== 'examination') throw new Error('合成检查夹具已变化')
  if (scenario === '冲突') option.indication = '合成冲突参数'
  const effective = [coronary, { ...renal, pack: { ...renal.pack, orderSets: [alternative] } }]
  const registry = { ...summary.registry, listEffective: () => effective }
  const mock = vi.spyOn(packs, 'activeRuntimeSummaryForSubject').mockReturnValue({ ...summary, registry,
    blockedPackIds: [], hasStageScopeRestriction: true, allowedPackOrderSetIds: [original.id, alternative.id] })
  try {
    for (const suffix of ['', `?templateId=${original.id}`, `?templateId=${alternative.id}`]) {
      const result = await world.runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/order-set-drafts${suffix}`, { headers })
      expect(result.status, await result.clone().text()).toBe(200)
      const { drafts } = orderSetDraftBundleSchema.parse(await result.json())
      expect(drafts).toHaveLength(suffix ? 1 : 2)
      if (suffix) expect(drafts[0]!.template.id).toBe(new URLSearchParams(suffix).get('templateId'))
      for (const [index, draft] of drafts.entries()) {
        if (scenario === '冲突') {
          expect(draft.items[0]).toMatchObject({ candidate: null, disposition: 'excluded',
            reasons: expect.arrayContaining([expect.objectContaining({ code: 'conflicting-pack-item' })]) })
        } else if (index === 0) {
          expect(draft.items[0]).toMatchObject({ candidate: { kind: 'examination' }, disposition: 'ready' })
        } else {
          expect(draft.items[0]).toMatchObject({ candidate: null, disposition: 'skipped',
            reasons: expect.arrayContaining([expect.objectContaining({ code: 'duplicate-pack-item' })]) })
        }
      }
    }
  } finally { mock.mockRestore() }
})

it('W4-8a 患者双包按决定签批，不覆盖同一患者本次门诊采用', async () => {
  const world = await open()
  const { patientId, caseId } = await startCase(world)
  const { cookie, actor } = world.doctor
  world.assign(patientId)
  const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }
  const post = (path: string, input: unknown) => world.runtime.app.request(`/api/his/v1/${path}`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, body: JSON.stringify({ input }),
  })
  const source = { subjectKind: 'patient' as const, subjectId: patientId }
  const outpatient = { subjectKind: 'outpatient' as const, subjectId: caseId }
  const declarations = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const bindings = () => declarations.readSubjectBindings!(actor, { patientId, ...outpatient }).items
  const packVersion = '2026-12-11.r1'
  const actions = ['coronary-cad', 't2dm-renal-care'].map(packId => ({ packId, packVersion, kind: 'activate', bindingRevision: 1,
    decisionId: `followup.${packId}`, protocol: declarations.getDeclaration(packId, packVersion)!.followUpProtocols[0]!, goals: [packId], reason: '合成随访' }))
  for (const { packId } of actions) {
    for (const subject of [source, outpatient]) {
      const adoption = await post(`patients/${patientId}/disease-pack-bindings/adopt`, { ...subject, packId, packVersion,
        expectedRevision: subject === outpatient ? bindings().find(entry => entry.binding.packId === packId)?.binding.revision ?? 0 : 0, reason: '合成采用' })
      expect(adoption.status, await adoption.clone().text()).toBe(200)
    }
  }
  const before = bindings()
  const read = declarations.readSubjectBindings!.bind(declarations)
  const decisions = actions.map(action => ({ decisionId: 'followup.main', packId: action.packId, packVersion,
    protocolId: action.protocol.id, protocolVersion: action.protocol.version }))
  const explicit = vi.spyOn(declarations, 'readSubjectBindings').mockImplementation((scope, key) => ({ ...read(scope, key),
    followUpDecisions: decisions }))
  const edit = (draft: unknown) => post('clinical-changesets/actions/edit', { ...source, expectedRev: 0,
    edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: draft }] }] })
  expect((await edit({ patientId, actions: actions.map(action => ({ ...action, decisionId: 'followup.main' })) })).status).toBe(422)
  expect((await edit({ patientId, actions })).status).toBe(409)
  for (const [index, entry] of decisions.entries()) entry.decisionId = actions[index]!.decisionId
  const choices = await world.runtime.app.request(`/api/his/v1/longitudinal/care-plans?patientId=${patientId}&subjectKind=patient&subjectId=${patientId}`, { headers })
  expect(await choices.json()).toMatchObject({ candidates: actions.map(({ packId, decisionId }) => ({ packId, decisionId })) })
  expect((await edit({ patientId: randomUUID(), actions })).status).toBe(403)
  expect((await edit({ patientId, actions: actions.map(action => ({ ...action, bindingRevision: 2 })) })).status).toBe(409)
  expect((await edit({ patientId, actions: actions.map(action => ({ ...action, protocol: { ...action.protocol,
    referralConditions: action.protocol.referralConditions.map(rule => ({ ...rule, id: 'forged-id' })) } })) })).status).toBe(409)
  const edited = await edit({ patientId, actions })
  expect(edited.status, await edited.clone().text()).toBe(200)
  const { data: { changeset } } = z.object({ data: z.object({ changeset: z.object({ rev: z.number(), groups: z.array(z.object({ groupId: z.string() })).length(1) }) }) }).parse(await edited.json())
  const selection = { ...source, expectedRev: changeset.rev, selectedGroupIds: [changeset.groups[0]!.groupId] }
  const preview = await post('clinical-changesets/actions/preview-sign', selection)
  const { payloadDigest } = z.object({ canSign: z.literal(true), payloadDigest: z.string() }).parse(await preview.json())
  const signed = await post('clinical-changesets/actions/sign', { ...selection, previewDigest: payloadDigest })
  expect(signed.status, await signed.clone().text()).toBe(200)
  explicit.mockRestore()
  expect(bindings()).toEqual(before)
  const plans = world.runtime.database.driver.prepare('SELECT plan_id,pack_id FROM care_plan ORDER BY pack_id').all()
  expect(plans).toHaveLength(2)
  for (const [index, action] of actions.entries()) {
    const { plan_id } = z.object({ plan_id: z.string(), pack_id: z.literal(action.packId) }).parse(plans[index])
    expect(declarations.readSubjectBindings!(actor, { patientId, subjectKind: 'care-plan', subjectId: plan_id }).items)
      .toMatchObject([{ binding: { packId: action.packId, decisionChoices: { [action.decisionId]: { declarationId: action.protocol.id } } } }])
  }
})

it.each(['propose', 'edit'])('W4-8a 门诊全部采纳病历和计划，保留医生编辑 %s', async mode => {
  const world = await open()
  const { patientId, caseId } = await startCase(world)
  const { actor, cookie } = world.doctor
  const source = { subjectKind: 'outpatient', subjectId: caseId }
  const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
  const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }
  const binding = await world.runtime.identity.resolveDelegatedSessionBinding!(new Headers(headers))
  const send = async (path: string, input: object) => {
    const delegated = path.endsWith('/propose')
    const request = new Request(`http://localhost/api/his/v1/${path}`, { method: 'POST',
      headers: { ...(delegated ? { origin: headers.origin, 'content-type': 'application/json' } : headers), 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...source, ...input } }) })
    if (delegated) bindInProcessDelegatedSessionRequest(request.headers, { ...actor, roleCode: z.literal('outpatient-doctor').parse(actor.roleCode),
      actorId: 'actor-clinician-assistant', delegatingActorId: actor.actorId,
      delegatedSessionId: binding.authSessionId, practitionerId: actor.practitionerId!, practitionerRoleId: actor.practitionerRoleId!,
      organizationId: actor.organizationId!, locationId: actor.locationId! })
    const response = await world.runtime.app.fetch(request)
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json()
  }
  await world.confirm(patientId, confirmation(caseId))
  await send(`patients/${patientId}/disease-pack-bindings/adopt`, { ...pack, expectedRevision: 1, reason: '随访' })
  const protocol = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]
  const value = { patientId, actions: [{ kind: 'activate', ...pack, bindingRevision: 2, decisionId: 'followup.main', protocol, goals: ['个体目标'], reason: '随访' }] }
  const endpoint = 'clinical-changesets/actions/'
  await send(endpoint + 'propose', { expectedRev: 0, turnId: randomUUID(), proposals: [{ groupKind: 'clinical-note',
    entries: [{ operation: 'set', fieldPath: 'clinicalNote.presentIllness', value: '合成现病史' }] }] })
  const fieldPath = 'longitudinal.actions'
  await send(endpoint + mode, mode === 'edit' ? { expectedRev: 1, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath, value }] }] }
    : { expectedRev: 1, turnId: randomUUID(), proposals: [{ groupKind: 'longitudinal-action', entries: [{ operation: 'set', fieldPath, value }] }] })
  const result = adoptClinicalChangesetResponseSchema.parse(await send(endpoint + 'adopt', { expectedRev: 2, scope: 'all' })).data
  expect(result.adoptedEntries.map(entry => entry.fieldPath).sort()).toEqual(mode === 'edit' ? ['clinicalNote.presentIllness'] : ['clinicalNote.presentIllness', fieldPath])
  expect(result.changeset.rev).toBe(3)
  expect(result.changeset.groups.every(group => !group.agentDrafts.length)).toBe(true)
  expect(result.changeset.groups.find(group => group.groupKind === 'longitudinal-action')).toMatchObject({ payload: value, lockedFieldPaths: [fieldPath] })
  const completed = editClinicalChangesetResponseSchema.parse(await send(endpoint + 'edit', {
    expectedRev: result.changeset.rev, edits: [{ groupKind: 'clinical-note', operations: Object.entries({
      chiefComplaint: '合成主诉', physicalExamination: '合成查体', assessment: '合成评估', disposition: '门诊随诊', followUp: '一周复诊',
    }).map(([field, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${field}`, value })) }],
  })).data.changeset
  const note = completed.groups.find(group => group.groupKind === 'clinical-note')!
  const plan = completed.groups.find(group => group.groupKind === 'longitudinal-action')!
  const order = mode === 'edit' ? [note, plan] : [plan, note]
  let expectedRev = completed.rev
  for (const group of order) {
    const selection = { expectedRev, selectedGroupIds: [group.groupId] }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await send(endpoint + 'preview-sign', selection))
    expect(preview.groups.map(item => item.groupId)).toEqual([group.groupId])
    expect(preview.canSign, JSON.stringify(preview.groups)).toBe(true)
    const signed = signClinicalChangesetResponseSchema.parse(await send(endpoint + 'sign', {
      ...selection, previewDigest: preview.payloadDigest, expectedVersions: preview.expectedVersions,
    })).data
    expect(signed.groups).toMatchObject([{ groupId: group.groupId, status: 'committed' }])
    if (group === order[0]) expect(signed.changeset.groups.find(item => item.groupId === order[1]!.groupId))
      .toMatchObject({ status: 'draft', payload: order[1]!.payload })
    expectedRev = signed.changeset.rev
  }
})

it('W4-8a 门诊双计划一次签批，原键恢复，退出旧指纹失效', async () => {
  const world = await open()
  const { patientId, caseId } = await startCase(world)
  const { cookie, actor } = world.doctor
  const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }
  const post = (path: string, input: unknown, key: string = randomUUID()) => world.runtime.app.request(`/api/his/v1/${path}`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ input }),
  })
  const subject = { subjectKind: 'outpatient', subjectId: caseId }
  const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
  expect((await world.confirm(patientId, confirmation(caseId))).status).toBe(200)
  world.assign(patientId)
  const before = exitImpactResponseSchema.parse(await (await world.preview(patientId)).json())
  expect((await post(`patients/${patientId}/disease-pack-bindings/adopt`, { ...subject, ...pack, expectedRevision: 1, reason: '随访' })).status).toBe(200)
  const declaration = world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!
  const actions = ['合成目标甲', '合成目标乙'].map((goal, index) => ({ kind: 'activate', ...pack, bindingRevision: 2,
    decisionId: `followup.plan-${index}`, protocol: declaration.followUpProtocols[0], goals: [goal], reason: '随访' }))
  const command = (action: string, input: object, key?: string) => post(`clinical-changesets/actions/${action}`, { ...subject, ...input }, key)
  const edit = await command('edit', { expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [
    { kind: 'set', fieldPath: 'longitudinal.actions', value: { patientId, actions } },
  ] }] })
  expect(edit.status, await edit.clone().text()).toBe(200)
  const { data: { changeset } } = z.object({ data: z.object({ changeset: z.object({ rev: z.number(), groups: z.array(z.object({ groupId: z.string() })).length(1) }) }) }).parse(await edit.json())
  const selection = { expectedRev: changeset.rev, selectedGroupIds: [changeset.groups[0]!.groupId] }
  const driver = world.runtime.database.driver
  driver.exec(`CREATE TRIGGER reject_preview_team BEFORE INSERT ON care_team_assignment
    WHEN NEW.subject_kind='care-plan' BEGIN SELECT RAISE(ABORT,'PREVIEW_TEAM_FAILURE'); END`)
  const blocked = await command('preview-sign', selection)
  expect(blocked.status).toBe(500)
  driver.exec('DROP TRIGGER reject_preview_team')
  const preview = await command('preview-sign', selection)
  expect(preview.status, await preview.clone().text()).toBe(200)
  const { payloadDigest } = z.object({ canSign: z.literal(true), payloadDigest: z.string() }).parse(await preview.json())
  const restoredPreview = await world.runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers })
  expect(restoredPreview.status, await restoredPreview.clone().text()).toBe(200)
  expect(await restoredPreview.json()).toMatchObject({ changeset: { lastPreview: { canSign: true, payloadDigest } } })
  const sign = () => command('sign', { ...selection, previewDigest: payloadDigest }, 'plan-signature')
  const db = world.runtime.database.driver
  db.exec(`CREATE TEMP TRIGGER reject_second_plan BEFORE INSERT ON fhir_resource WHEN NEW.resource_type='CarePlan'
    AND EXISTS (SELECT 1 FROM fhir_resource WHERE resource_type='CarePlan') BEGIN SELECT RAISE(ABORT,'PLAN_TEST_FAILURE'); END`)
  const failed = await command('sign', { ...selection, previewDigest: payloadDigest })
  expect(failed.status).toBe(500)
  db.exec('DROP TRIGGER reject_second_plan')
  for (const table of ['care_plan', 'care_plan_revision']) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
  for (const table of ['patient_pack_binding', 'care_team_assignment', 'clinical_changeset']) {
    expect(db.prepare(`SELECT * FROM ${table} WHERE subject_kind='care-plan'`).all()).toEqual([])
  }
  expect(db.prepare("SELECT * FROM fhir_resource WHERE resource_type='CarePlan'").all()).toEqual([])
  const result = await sign()
  expect(result.status, await result.clone().text()).toBe(200)
  const receipt = await result.json()
  expect(receipt).toMatchObject({ data: { outcome: 'committed', groups: [{ commandOperation: 'longitudinal.action.apply' }] } })
  expect(await (await sign()).json()).toEqual(receipt)
  expect(new AuditQuery(world.runtime.database).list(actor).filter(event => event.operation === 'longitudinal.action.apply' && event.outcome === 'success')).toHaveLength(1)
  expect((await command('sign', { ...selection, previewDigest: 'a'.repeat(64) }, 'plan-signature')).status).toBe(409)
  const impact = exitImpactResponseSchema.parse(await (await world.preview(patientId)).json())
  expect(impact.plans).toHaveLength(2)
  const planId = impact.plans[0]!.planId
  const get = (path: string) => world.runtime.app.request(path, { headers })
  const endpoint = '/api/his/v1/longitudinal/care-plans'
  const list = await get(`${endpoint}?patientId=${patientId}`)
  expect(list.status).toBe(200)
  expect(await list.json()).toMatchObject({ plans: [{ version: 1 }, { version: 1 }] })
  const detail = await (await get(`${endpoint}/${planId}`)).json()
  expect(await readCarePlanCli(world.runtime, world.doctor, planId)).toEqual(detail)
  expect(db.prepare("SELECT status FROM clinical_changeset WHERE subject_kind='care-plan'").all()).toEqual([{ status: 'open' }, { status: 'open' }])
  const choices = await get(`${endpoint}?patientId=${patientId}&subjectKind=outpatient&subjectId=${caseId}`)
  expect(await choices.json()).toMatchObject({ candidates: [
    { ...pack, adopted: true, bindingRevision: 2, protocol: { id: 'cad-secondary-prevention-followup' } },
    { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1', adopted: false, bindingRevision: 0, protocol: { id: 't2dm-renal-medication-followup' } },
  ] })
  expect(detail).toMatchObject({ plan: { ...pack, patientId, planId, status: 'active', authorRoleId: actor.practitionerRoleId } })
  expect(await (await get(`/fhir/R5/CarePlan/${planId}`)).json()).toMatchObject({ resourceType: 'CarePlan', id: planId, subject: { reference: `Patient/${patientId}` } })
  expect(await (await get(`/fhir/R5/CarePlan/${planId}/_history`)).json()).toMatchObject({ entry: [{ resource: { id: planId } }] })
  expect(await (await get(`/fhir/R5/CarePlan/${planId}/_history/1`)).json()).toMatchObject({ resourceType: 'CarePlan', id: planId })
  expect(db.prepare("SELECT owner_kind FROM fhir_resource WHERE resource_type='CarePlan'").all()).toEqual([
    { owner_kind: 'domain-projection' }, { owner_kind: 'domain-projection' },
  ])
  expect(await (await get(`/fhir/R5/CarePlan?patient=Patient/${patientId}&_total=accurate`)).json()).toMatchObject({ total: 2,
    entry: [{ resource: { resourceType: 'CarePlan' } }, { resource: { resourceType: 'CarePlan' } }] })
  expect(await (await world.exit(patientId, { packId: pack.packId, expectedRevision: 1, fingerprint: before.fingerprint, reason: '合成退出' })).json())
    .toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  expect((await world.exit(patientId, { packId: pack.packId, expectedRevision: 1, fingerprint: impact.fingerprint, reason: '合成退出' })).status).toBe(200)
  expect(await (await get(`${endpoint}/${planId}`)).json()).toEqual(detail)
  expect(world.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).readSubjectBindings!(actor,
    { patientId, subjectKind: 'care-plan', subjectId: planId }).items).toMatchObject([{ binding: { ...pack, status: 'adopted' } }])
  for (const invalid of ["status='invalid'", "status='revoked'", "termination_reason='禁止'", "goals_json='[]'", "pack_version='missing'"]) {
    expect(() => db.exec(`UPDATE care_plan SET ${invalid}`)).toThrow(/constraint/i)
  }
  expect(() => db.exec(`INSERT INTO care_plan_revision SELECT * FROM care_plan_revision`)).toThrow(/UNIQUE/)
  const insertCopy = db.transaction((expression: string) => {
    db.prepare(`INSERT INTO care_plan SELECT workspace_id,epoch,'copy','copy',patient_id,origin_encounter_id,author_role_id,
      organization_id,status,current_version,effective_at,pack_id,pack_version,protocol_id,protocol_version,goals_json,termination_reason
      FROM care_plan WHERE plan_id=?`).run(planId)
    db.prepare(`INSERT INTO care_plan_revision SELECT workspace_id,epoch,'copy',1,json_set(${expression},'$.planId','copy'),
      author_role_id,revision_reason,created_at FROM care_plan_revision WHERE plan_id=?`).run(planId)
    throw new Error('accepted invalid plan')
  })
  for (const field of ['subjectKind', 'subjectId', 'decisionId', 'patientId', 'originEncounterId', 'attendingRoleId', 'protocol',
    'protocol.candidateTimepoints', 'goals', 'contentHash', 'bindingRevision', 'effectiveAt', 'reason', 'packVersion']) {
    expect(() => insertCopy(`json_remove(snapshot_json,'$.${field}')`), field).toThrow(/INVALID_CARE_PLAN|CHECK/)
  }
  for (const invalid of ["'$.subjectId','other'", "'$.decisionId',123", "'$.decisionId',' '", "'$.subjectKind','patient'",
    "'$.patientId','other'", "'$.protocol.id','other'", "'$.goals',json('[null]')"]) {
    expect(() => insertCopy(`json_set(snapshot_json,${invalid})`), invalid).toThrow(/INVALID_CARE_PLAN|CHECK/)
  }
  expect(() => insertCopy('snapshot_json')).toThrow(/UNIQUE.*care_plan_source_decision/)
  expect(() => db.exec(`INSERT INTO care_plan_revision SELECT workspace_id,'other',plan_id,version,snapshot_json,author_role_id,revision_reason,created_at FROM care_plan_revision`)).toThrow(/FOREIGN KEY/)
  expect(() => db.exec(`UPDATE care_plan_revision SET snapshot_json='{}'`)).toThrow(/IMMUTABLE/)
  expect(() => db.exec('DELETE FROM care_plan_revision')).toThrow(/IMMUTABLE/)
  const backupPath = join(world.root, 'plan-backup.sqlite')
  const backup = await backupDatabase(world.runtime.database, backupPath)
  const freshHash = canonicalStateHash(world.runtime.database)
  expect(backup.canonicalStateHash).toBe(freshHash)
  const migrations = join(world.root, 'before-plan')
  cpSync(new URL('../drizzle', import.meta.url), migrations, { recursive: true,
    filter: path => !path.endsWith('.sql') || path.split('/').at(-1)! < '0177_' })
  const upgraded = openClinMeshDatabase({ databasePath: join(world.root, 'upgraded.sqlite'), busyTimeoutMs: 5000 })
  try {
    applyMigrations(upgraded, migrations)
    const target = upgraded.driver
    target.exec('DROP TABLE disease_pack_activation_override; DROP TABLE disease_pack_exit_state; DROP TABLE disease_pack_registry_activation')
    target.prepare('ATTACH DATABASE ? AS fixture').run(backupPath)
    const tables = z.array(z.object({ name: z.string().regex(/^\w+$/) })).parse(target.prepare(`SELECT name FROM main.sqlite_schema
      WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='schema_migration'
        AND name IN (SELECT name FROM fixture.sqlite_schema WHERE type='table') ORDER BY rowid`).all())
    target.transaction(() => {
      target.pragma('defer_foreign_keys = ON')
      for (const { name } of tables) {
        const columns = z.array(z.object({ name: z.string().regex(/^\w+$/) })).parse(target.pragma(`table_info("${name}")`))
          .map(column => `"${column.name}"`).join(',')
        target.exec(`INSERT OR REPLACE INTO main."${name}" (${columns}) SELECT ${columns} FROM fixture."${name}"`)
      }
    })()
    expect(applyMigrations(upgraded).applied).toEqual(['0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    target.transaction(() => {
      target.exec(`UPDATE main.scenario_epoch_state AS target SET wall_anchor_ms = source.wall_anchor_ms
        FROM fixture.scenario_epoch_state AS source
        WHERE target.workspace_id = source.workspace_id AND target.epoch = source.epoch`)
      const fields = 'workspace_id,epoch,plan_id,fhir_id,patient_id,origin_encounter_id,author_role_id,organization_id,status,current_version,effective_at,pack_id,pack_version,protocol_id,protocol_version,goals_json,termination_reason'
      expect(target.prepare(`INSERT INTO care_plan (${fields}) SELECT ${fields} FROM fixture.care_plan`).run().changes).toBe(2)
      expect(target.prepare('INSERT INTO care_plan_revision SELECT * FROM fixture.care_plan_revision').run().changes).toBe(2)
      // 0177 之前的库没有运行记录和文书来源列，升级后再装入这两份合成快照。
      target.exec('INSERT INTO ambient_trigger_run SELECT * FROM fixture.ambient_trigger_run')
      target.exec('INSERT INTO outpatient_advice_run SELECT * FROM fixture.outpatient_advice_run')
      target.exec('INSERT INTO outpatient_advice_revision SELECT * FROM fixture.outpatient_advice_revision')
      target.exec('INSERT OR REPLACE INTO signed_clinical_document SELECT * FROM fixture.signed_clinical_document')
      expect(target.prepare('INSERT INTO previsit_task SELECT * FROM fixture.previsit_task').run().changes).toBe(1)
    })()
    target.exec('DETACH DATABASE fixture')
    expect(target.pragma('foreign_key_check')).toEqual([])
    expect(canonicalStateHash(upgraded)).toBe(freshHash)
  } finally { upgraded.close() }
  const restored = await restoreDatabase({ authorityDatabasePath: world.runtime.database.databasePath, backupPath,
    destinationPath: join(world.root, 'restored.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)
  await world.runtime.close()
  runtimes.splice(runtimes.indexOf(world.runtime), 1)
  const restarted = await open(world.root)
  const replay = await restarted.runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', { method: 'POST',
    headers: { ...headers, cookie: restarted.doctor.cookie, 'idempotency-key': 'plan-signature' },
    body: JSON.stringify({ input: { ...subject, ...selection, previewDigest: payloadDigest } }) })
  expect(await replay.json()).toEqual(receipt)
})

it('退出长期管理须患者责任，重启保留无计划快照，重新确认后仍可恢复退出原回执', async () => {
  const work = await open()
  const { patientId, caseId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  expect((await work.preview(patientId)).status).toBe(403)
  work.assign(patientId)
  const preview = await work.preview(patientId)
  expect(preview.status).toBe(200)
  const impact = z.object({ fingerprint: z.string() }).passthrough().parse(await preview.json())
  expect(impact).toMatchObject({ patientId, packId: 'coronary-cad', revision: 1, status: 'complete', plans: [] })
  const body = { packId: 'coronary-cad', expectedRevision: 1, fingerprint: impact.fingerprint, reason: '患者转诊' }
  const other = await startCase(work)
  expect((await work.confirm(other.patientId, confirmation(other.caseId))).status).toBe(200)
  work.assign(other.patientId)
  expect(await (await work.exit(other.patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  for (const invalid of [{ reason: ' ' }, { fingerprint: 'bad' }, { patientId: 'other' }]) expect((await work.exit(patientId, { ...body, ...invalid })).status).toBe(400)
  const keys = [randomUUID(), randomUUID()]
  const results = await Promise.all(keys.map(key => work.exit(patientId, body, key)))
  expect(results.map(result => result.status).sort()).toEqual([200, 409])
  expect(await results.find(result => result.status === 409)!.json()).toMatchObject({ error: { code: 'PACK_BINDING_REV_CONFLICT' } })
  const winner = results.findIndex(result => result.status === 200)
  const receipt = confirmPatientPackBindingResponseSchema.parse(await results[winner]!.json())
  expect(receipt.data.binding).toMatchObject({ status: 'exited', revision: 2, exitedAt: expect.any(String), exitedByActorId: work.doctor.actor.actorId, exitReason: body.reason, affectedPlans: [] })
  await work.runtime.close()
  runtimes.splice(runtimes.indexOf(work.runtime), 1)
  const restarted = await open(work.root)
  expect(await (await restarted.read(patientId)).json()).toEqual({ patientId, items: [receipt.data.binding] })
  expect((await restarted.confirm(patientId, { ...confirmation(caseId, 2), evidence: [] })).status).toBe(400)
  expect((await restarted.confirm(patientId, confirmation(caseId, 2))).status).toBe(200)
  expect(await (await restarted.exit(patientId, body, keys[winner])).json()).toEqual(receipt)
  const history = new AuditQuery(restarted.runtime.database).list(restarted.doctor.actor)
  expect(history.filter(event => event.operation === 'doctor.patient.disease-pack-binding.exit' && event.outcome === 'success')).toHaveLength(1)
  expect((await restarted.exit(patientId, { ...body, reason: '其他理由' }, keys[winner])).status).toBe(409)
  expect(await (await restarted.read(patientId)).json()).toMatchObject({ items: [{ status: 'active', revision: 3, exitedAt: null }] })
  const current = await previewExitCli(restarted.runtime, restarted.doctor, patientId, body.packId)
  const cli = await writeEnrollmentCli(restarted.runtime, restarted.doctor, { ...body, patientId, expectedRevision: current.revision, fingerprint: current.fingerprint }, randomUUID(), 'exit')
  expect(cli.data.binding).toMatchObject({ status: 'exited', revision: 4, affectedPlans: [] })
}, 60_000)

it('退出完整核验两份计划，拒绝隐藏、不可用、新增与事务内版本漂移，原键恢复不重查', async () => {
  const plans = ['first', 'hidden'].map(planId => ({ planId, status: 'active' as const, version: '1', packVersion: 'v1', responsibility: { subjectKind: 'care-plan' as const, subjectId: planId, organizationId: 'unit' } }))
  let unavailable = false
  let denied = true
  let barrier = false
  const work = await open(undefined, undefined, {
    listCompletePlans: () => unavailable ? { status: 'unavailable', reason: 'hidden' } : { status: 'complete', plans },
    assertPlanWrite: (_actor, plan) => {
      if (denied && plan.planId === 'hidden') throw new Error(plan.planId)
      if (barrier) plans[0]!.version = '2'
    },
  })
  const { caseId, patientId } = await startCase(work)
  expect((await work.confirm(patientId, confirmation(caseId))).status).toBe(200)
  work.assign(patientId)
  const forbidden = await work.preview(patientId)
  expect(forbidden.status).toBe(403)
  expect(await forbidden.text()).not.toContain('hidden')
  denied = false
  const impact = z.object({ fingerprint: z.string() }).passthrough().parse(await (await work.preview(patientId)).json())
  expect(impact).toMatchObject({ status: 'complete', plans })
  const body = { packId: 'coronary-cad', expectedRevision: 1, reason: '转诊交接', fingerprint: impact.fingerprint }
  denied = true
  expect((await work.exit(patientId, body)).status).toBe(403)
  denied = false
  unavailable = true
  expect((await work.preview(patientId)).status).toBe(503)
  expect((await work.exit(patientId, body)).status).toBe(503)
  unavailable = false
  plans.push({ ...plans[0]!, planId: 'new', responsibility: { ...plans[0]!.responsibility, subjectId: 'new' } })
  expect(await (await work.exit(patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  plans.pop()
  barrier = true
  expect(await (await work.exit(patientId, body)).json()).toMatchObject({ error: { code: 'PACK_BINDING_IMPACT_CHANGED' } })
  barrier = false
  expect(await (await work.read(patientId)).json()).toMatchObject({ items: [{ revision: 1, status: 'active' }] })
  const fresh = z.object({ fingerprint: z.string() }).parse(await (await work.preview(patientId)).json())
  const key = randomUUID()
  const input = { ...body, ...fresh }
  const receipt = await (await work.exit(patientId, input, key)).json()
  expect(receipt).toMatchObject({ data: { binding: { affectedPlans: plans, status: 'exited' } } })
  expect(plans.map(plan => plan.status)).toEqual(['active', 'active'])
  denied = true
  expect(await (await work.read(patientId)).text()).not.toContain('hidden')
  unavailable = true
  expect(await (await work.exit(patientId, input, key)).json()).toEqual(receipt)
}, 60_000)

it('责任医生经 HTTP 确认长期入组并在重启后读取来源、依据、署名和修订，不含主体选择或包版本', async () => {
  const w = await open()
  const subject = await startCase(w)
  const response = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(response.status, await response.clone().text()).toBe(200)
  const receipt = confirmPatientPackBindingResponseSchema.parse(await response.json())
  expect(receipt).toMatchObject({ data: { binding: { patientId: subject.patientId, packId: 'coronary-cad', status: 'active', sourceKind: 'clinician-confirm', revision: 1, packVersion: null, subjectKind: null, subjectId: null, decisionChoices: {}, activatedByActorId: w.doctor.actor.actorId } } })
  const before = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  expect(before).toMatchObject({ patientId: subject.patientId, items: [expect.objectContaining({ revision: 1, evidence: [expect.objectContaining({ reason: '医生评估需长期冠心病管理' })] })] })
  await w.runtime.close()
  runtimes.splice(runtimes.indexOf(w.runtime), 1)
  const restarted = await open(w.root)
  expect(await (await restarted.read(subject.patientId)).json()).toEqual(before)
}, 60_000)

it('CLI 按已读修订确认；同期望并发仅一方成功，条件改变及 Epoch 关闭后仍先恢复原回执', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = confirmation(subject.caseId)
  const key = 'enroll-cli-866'
  const receipt = await writeEnrollmentCli(w.runtime, w.doctor, { patientId: subject.patientId, ...body }, key, 'confirm')
  const raced = await Promise.all([w.confirm(subject.patientId, confirmation(subject.caseId, 1)), w.confirm(subject.patientId, confirmation(subject.caseId, 1))])
  expect(raced.map(response => response.status).sort()).toEqual([200, 409])
  expect(await raced.find(response => response.status === 409)!.json()).toMatchObject({ error: { code: 'PACK_BINDING_REV_CONFLICT' } })
  expect(confirmPatientPackBindingResponseSchema.parse(await raced.find(response => response.status === 200)!.json()).data.binding.revision).toBe(2)
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
  })
  expect(disabled.status).toBe(200)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const audits = new AuditQuery(w.runtime.database).list(w.doctor.actor).filter(event => event.operation === 'doctor.patient.disease-pack-binding.confirm' && event.outcome === 'success')
  expect(audits).toHaveLength(2)
  const reset = await w.runtime.app.request(`/api/sim/v1/scenario-runs/${admin.actor.scenarioRunId}/actions/reset`, {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: '{}',
  })
  expect(reset.status, await reset.clone().text()).toBe(200)
  const lookup = await w.runtime.app.request(`/api/his/v1/command-receipts?operationId=doctor.patient.disease-pack-binding.confirm&idempotencyKey=${key}`, { headers: { cookie: w.doctor.cookie, 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! } })
  expect(lookup.status, await lookup.clone().text()).toBe(200)
  expect(commandReceiptLookupSchema.parse(await lookup.json()).response).toEqual(receipt)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const current = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: w.doctor.cookie }))).actor
  expect(current.epoch).not.toBe(w.doctor.actor.epoch)
  const rejected = await w.confirm(subject.patientId, body)
  expect(rejected.status).toBe(422)
  expect(await rejected.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  w.runtime.fhir.create(current, { resourceType: 'Patient', id: subject.patientId, active: true })
  const team = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => team.recordBackupDoctorTakeover(current, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: current.organizationId!, practitionerRoleId: current.practitionerRoleId!,
  }))
  const fresh = await w.read(subject.patientId)
  expect(fresh.status).toBe(200)
  expect(await fresh.json()).toEqual({ patientId: subject.patientId, items: [] })
}, 60_000)

it('封闭输入拒绝自报状态、科室、信任、确诊及无依据；护士、管理员、不可信来源与跨患者主体被拒绝', async () => {
  const w = await open()
  const a = await startCase(w)
  const b = await startCase(w)
  const body = confirmation(a.caseId)
  for (const extra of [{ status: 'active' }, { departmentCode: 'cardiology' }, { trustLevel: 'builtin' }, { sourceKind: 'confirmed-diagnosis' }, { evidence: [] }, { evidence: [{ kind: 'model-diagnosis', diagnosis: '冠心病' }] }, { evidence: [{ kind: 'clinician-assessment', note: '已核验', confirmed: true }] }]) {
    expect((await w.confirm(a.patientId, { ...body, ...extra })).status).toBe(400)
  }
  for (const email of ['triage@demo.clinmesh.local', 'admin@demo.clinmesh.local']) {
    const session = await w.login(email)
    expect((await w.preview(a.patientId, session)).status).toBe(403)
    expect((await w.exit(a.patientId, { packId: body.packId, expectedRevision: 1, reason: '转诊', fingerprint: 'a'.repeat(64) }, randomUUID(), session)).status).toBe(403)
    expect((await w.confirm(a.patientId, body, randomUUID(), await w.login(email))).status).toBe(403)
    expect((await w.read(a.patientId, await w.login(email))).status).toBe(403)
  }
  expect((await w.confirm(a.patientId, body, randomUUID(), w.doctor, 'https://untrusted.example')).status).toBe(403)
  const crossPatient = await w.confirm(b.patientId, body)
  expect(crossPatient.status).toBe(422)
  expect(await crossPatient.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  expect((await w.confirm(a.patientId, { ...body, evidence: [{ kind: 'clinical-fact', factId: 'missing', sourceReference: 'Condition/missing', sourceVersion: '1' }] })).status).toBe(422)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(a.patientId)).json()).items).toEqual([])
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(b.patientId)).json()).items).toEqual([])
  const confirmed = await w.confirm(a.patientId, body)
  expect(confirmed.status).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await confirmed.json()).data.binding
  expect(binding.patientId).toBe(a.patientId)
  expect(await (await w.read(a.patientId)).json()).toEqual({ patientId: a.patientId, items: [binding] })
  expect(await (await w.read(b.patientId)).json()).toEqual({ patientId: b.patientId, items: [] })
}, 60_000)

it('仅凭触发建议不得读取或更新异常生效入组', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    .findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  expect(candidate.basis.length).toBeGreaterThan(0)
  const actor = w.doctor.actor
  const time = '2026-01-01T00:00:00.000Z'
  w.runtime.database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,created_by_actor_id,updated_by_actor_id,created_at,updated_at,activated_at,activated_by_actor_id)
    VALUES (?,?,'invalid-active','enrollment',?,'coronary-cad','active','trigger-suggestion',?,1,?,?,?,?,?,?)`)
    .run(actor.workspaceId, actor.epoch, patientId, JSON.stringify([{ kind: 'trigger-suggestion', candidate }]), actor.actorId, actor.actorId, time, time, time, actor.actorId)
  for (const response of [await w.read(patientId), await w.confirm(patientId, confirmation(caseId, 1))]) {
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { code: 'PACK_BINDING_EVIDENCE_INVALID' } })
  }
}, 60_000)

it('医生采信长编号外院事实后可精确确认并重读入组依据', async () => {
  const w = await open()
  const { caseId, patientId } = await startCase(w)
  const sourceReference = 'external-866'.padEnd(400, 'x')
  w.runtime.clinicalEvidence.attachExternalVisibleHistoryReader(input => input.subject.patientId !== patientId ? [] : [{
    entryId: 'history-866', sourceReference, resourceType: 'Condition', title: '合成冠心病史', clinicalDate: '2026-08-20T09:00:00+08:00',
    clinical: { title: '合成冠心病史', code: { coding: [{ code: 'I25.1', display: '冠心病' }] }, verificationStatus: { coding: [{ code: 'confirmed' }] } },
  }])
  const path = `/api/his/v1/outpatient/cases/${caseId}`
  const headers = { cookie: w.doctor.cookie, 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }
  const ledger = clinicalFactLedgerSchema.parse(await (await w.runtime.app.request(`${path}/clinical-fact-ledger`, { headers })).json())
  const fact = ledger.facts.find(row => row.provenance.recordId === sourceReference)!
  expect(fact.factId.length).toBeGreaterThan(128)
  const bindings = () => w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).readSubjectBindings!(w.doctor.actor, { subjectKind: 'outpatient', subjectId: caseId, patientId })
  expect(bindings().items).toEqual([])
  const verified = await w.runtime.app.request(`${path}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { factId: fact.factId, expectedSourceVersion: fact.provenance.recordVersion } }),
  })
  expect(verified.status, await verified.clone().text()).toBe(200)
  expect(bindings().items.find(item => item.binding.packId === 'coronary-cad')?.binding).toMatchObject({ status: 'suggested', sourceKind: 'trigger-suggestion' })
  expect(bindings().enrollments).toEqual([])
  const evidence = [{ kind: 'clinical-fact', factId: fact.factId, sourceReference: `Condition/${sourceReference}`, sourceVersion: fact.provenance.recordVersion }]
  const response = await w.confirm(patientId, { ...confirmation(caseId), evidence })
  expect(response.status, await response.clone().text()).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await response.json()).data.binding
  expect(binding.evidence).toMatchObject([{ basis: evidence }])
  expect(await (await w.read(patientId)).json()).toEqual({ patientId, items: [binding] })
}, 60_000)

it('交班只读及已完成责任不能确认入组；另一当前主体写权也不能使旧责任恢复写入', async () => {
  const w = await open()
  const subject = await startCase(w)
  await startCase(w)
  const cookie = await selectAdditionalDoctorRole(w.runtime, 'Synthetic-Password-Aa1!')
  const other = { cookie, actor: (await w.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  const list = await w.runtime.app.request(`/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${subject.caseId}`, { headers: { cookie: w.doctor.cookie } })
  const assignments = z.object({ assignments: z.array(z.object({ assignmentId: z.string(), status: z.string(), practitionerRoleId: z.string().nullable() })) }).parse(await list.json()).assignments
  const active = assignments.find(row => row.status === 'active' && row.practitionerRoleId === w.doctor.actor.practitionerRoleId)!
  const transferred = await w.runtime.app.request('/api/his/v1/care-team/actions/transfer', {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId: subject.caseId, expectedAssignmentId: active.assignmentId, targetPractitionerRoleId: other.actor.practitionerRoleId!, reason: '合成交班' } }),
  })
  expect(transferred.status, await transferred.clone().text()).toBe(200)
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(403)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(200)
  w.runtime.commands.runInTransaction(() => careTeam.completeOutpatientAttending(other.actor, { caseId: subject.caseId, endedAt: '2026-12-11T00:00:00.000Z' }))
  expect((await w.read(subject.patientId, other)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1), randomUUID(), other)).status).toBe(403)
}, 60_000)

it('真实主体科室停用阻止新确认而保留入组；模型提案／未采信事实或过期版本不能充当依据', async () => {
  const w = await open()
  const subject = await startCase(w)
  const publisher = w.runtime.moduleHost.ports.resolve(CLINICAL_REPORTED_FACTS_PORT)
  const fact = w.runtime.commands.execute({ context: w.doctor.actor, operation: 'test.synthetic-fact', input: {}, idempotencyKey: randomUUID(), expectedVersions: {}, dataSchema: clinicalReportedFactSchema }, () => ({ effects: [], data: publisher.registerInCurrentTransaction(w.doctor.actor, {
    patientId: subject.patientId, subjectKind: 'outpatient', subjectId: subject.caseId, sourceSystemId: 'clinmesh-ambient-scribe',
    category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }, presence: 'present',
    value: { rawText: '100 umol/L', normalizedValue: { value: 100, unit: 'umol/L' } }, institutionScope: 'local',
    sourceReference: 'SyntheticScribe/866'.padEnd(512, 'x'), sourceVersion: '1', sourceItemKey: 'creatinine', effectiveAt: '2026-08-24T00:00:00.000Z',
  }) })).data
  const body = { ...confirmation(subject.caseId), evidence: [{ kind: 'clinical-fact', factId: fact.reportedFactId, sourceReference: `ClinicalReportedFact/${fact.sourceReference}`, sourceVersion: '1' }] }
  expect((await w.confirm(subject.patientId, body)).status).toBe(422)
  const verified = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(verified.status, await verified.clone().text()).toBe(200)
  clinicalFactVerificationResponseSchema.parse(await verified.json())
  expect((await w.confirm(subject.patientId, { ...body, evidence: [{ ...body.evidence[0], sourceVersion: '2' }] })).status).toBe(422)
  const accepted = await w.confirm(subject.patientId, body)
  expect(accepted.status, await accepted.clone().text()).toBe(200)
  expect(confirmPatientPackBindingResponseSchema.parse(await accepted.clone().json()).data.binding.evidence[0]).toMatchObject({ basis: body.evidence })
  const admin = await w.login('admin@demo.clinmesh.local')
  const catalog = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
  const departmentCode = catalog.getEpochBoundPack(admin.actor.workspaceId, admin.actor.epoch)!.organization.departments.find(item => item.id === 'department-general-medicine')!.code
  const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode }, expectedRevision: 0 }) })
  expect(response.status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1))).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]?.revision).toBe(1)
}, 60_000)

it('获授权智能体可查询入组但不能确认或退出，跨工作区患者输入不返回其他工作区状态', async () => {
  const w = await open()
  const subject = await startCase(w)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(200)
  const admin = await w.login('admin@demo.clinmesh.local')
  const headers = new Headers({ cookie: admin.cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! })
  const client = await w.runtime.identity.createAgentClient(headers, { name: '合成入组只读代理' }, randomUUID())
  for (const purpose of ['assist', 'evaluation'] as const) {
    await expect(w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.exit'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose, ttlSeconds: 3600 }, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED' })
    await expect(w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.confirm'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose, ttlSeconds: 3600 }, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED' })
  }
  const grant = await w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.read'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose: 'assist', ttlSeconds: 3600 }, randomUUID())
  const read = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings`, { headers: { authorization: `Bearer ${grant.token}` } })
  expect(read.status, await read.clone().text()).toBe(200)
  const before = readPatientPackBindingsResponseSchema.parse(await read.json())
  expect(before.items).toMatchObject([{ status: 'active', revision: 1 }])
  const write = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings/confirm`, { method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: confirmation(subject.caseId, 1) }) })
  expect(write.status).toBe(403)
  w.assign(subject.patientId)
  const { packId, revision, fingerprint } = exitImpactResponseSchema.parse(await (await w.preview(subject.patientId)).json())
  const exit = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings/exit`, {
    method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { packId, expectedRevision: revision, fingerprint, reason: '患者转诊' } }),
  })
  expect(exit.status).toBe(403)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())).toEqual(before)
  const { database, fhir } = w.runtime
  const original = w.doctor.actor
  const scope = { workspaceId: 'other-866', epoch: original.epoch, scenarioRunId: 'run-other-866', scenarioId: 'synthetic', workspaceName: '另一工作区' }
  new WorkspaceRepository(database).install(scope)
  database.driver.prepare(`INSERT INTO scenario_epoch_state VALUES (?,?,?,?,1,'2026-08-24T00:00:00.000Z',1,'initial',1787533200000)`).run(scope.workspaceId, scope.epoch, scope.scenarioRunId, scope.scenarioId)
  const registrar = await w.login('registrar@demo.clinmesh.local')
  database.driver.prepare("UPDATE workspace_membership SET status='suspended' WHERE workspace_id=? AND actor_id=?").run(original.workspaceId, registrar.actor.actorId)
  database.driver.prepare(`INSERT INTO workspace_membership SELECT 'other-member', ?, user_id, ?, 'active', created_at FROM workspace_membership WHERE workspace_id=? AND actor_id=?`).run(scope.workspaceId, original.actorId, original.workspaceId, registrar.actor.actorId)
  database.driver.prepare('INSERT INTO practitioner_role_binding SELECT ?,practitioner_role_id,practitioner_id,role_code,organization_id,location_id,active FROM practitioner_role_binding WHERE workspace_id=? AND practitioner_role_id=?').run(scope.workspaceId, original.workspaceId, original.practitionerRoleId!)
  database.driver.prepare("INSERT INTO membership_practitioner_role VALUES ('other-member',?,?)").run(scope.workspaceId, original.practitionerRoleId!)
  for (const [type, id] of [['Organization', original.organizationId!], ['Location', original.locationId!], ['Practitioner', original.practitionerId!], ['PractitionerRole', original.practitionerRoleId!]] as const) {
    fhir.create(scope, fhir.read(original, type, id))
  }
  fhir.create(scope, { resourceType: 'Patient', id: subject.patientId, active: true })
  const other = await w.login('registrar@demo.clinmesh.local')
  expect(other.actor.workspaceId).toBe(scope.workspaceId)
  const denied = await w.read(subject.patientId, other)
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
  const mismatch = await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)
  expect(mismatch.status).toBe(422)
  expect(await mismatch.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  const team = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => team.recordBackupDoctorTakeover(other.actor, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: other.actor.organizationId!, practitionerRoleId: other.actor.practitionerRoleId!,
  }))
  expect(await (await w.read(subject.patientId, other)).json()).toEqual({ patientId: subject.patientId, items: [] })
  database.driver.prepare(`INSERT INTO patient_pack_binding (workspace_id,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,evidence_json,revision,activated_at,activated_by_actor_id,created_by_actor_id,updated_by_actor_id,created_at,updated_at)
    SELECT ?,epoch,binding_id,binding_kind,patient_id,pack_id,status,source_kind,json_set(evidence_json,'$[0].reason','另一工作区'),7,activated_at,activated_by_actor_id,created_by_actor_id,updated_by_actor_id,created_at,updated_at FROM patient_pack_binding WHERE workspace_id=? AND patient_id=? AND binding_kind='enrollment'`).run(scope.workspaceId, original.workspaceId, subject.patientId)
  const otherRead = await w.read(subject.patientId, other)
  expect(otherRead.status).toBe(200)
  const isolated = readPatientPackBindingsResponseSchema.parse(await otherRead.json())
  expect(isolated.items).toMatchObject([{ revision: 7, evidence: [{ reason: '另一工作区' }] }])
  const updated = await w.confirm(subject.patientId, confirmation(subject.caseId, 1))
  expect(updated.status).toBe(200)
  const binding = confirmPatientPackBindingResponseSchema.parse(await updated.json()).data.binding
  expect(binding.revision).toBe(2)
  expect(await (await w.read(subject.patientId)).json()).toEqual({ patientId: subject.patientId, items: [binding] })
  expect(await (await w.read(subject.patientId, other)).json()).toEqual(isolated)
}, 60_000)

it('不同主体病例开关不覆盖入组；建议和退出记录可明确确认，非法持久 JSON 拒绝读取', async () => {
  const w = await open()
  const subject = await startCase(w)
  const confirmed = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(confirmed.status).toBe(200)
  const original = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  const disableCasePack = async (caseId: string, expectedVersion: number, note?: string) => {
    const toggle = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/toggle`, {
      method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json',
        'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! },
      body: JSON.stringify({ input: { overrideMode: 'disabled', expectedVersion, note } }),
    })
    expect(toggle.status, await toggle.clone().text()).toBe(200)
    expect(diseasePackToggleResponseSchema.parse(await toggle.json()).data.bindingStatus).toBe('disabled')
  }
  await disableCasePack(subject.caseId, 1, '仅停用本次就诊')
  expect(await (await w.read(subject.patientId)).json()).toEqual(original)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: (await w.login('registrar@demo.clinmesh.local')).cookie } })).json())
  const departmentId = 'department-other-866'
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  expect(generalLocation).toBeDefined()
  expect(catalog.departments.some(item => item.id === departmentId)).toBe(false)
  w.runtime.fhir.create(w.doctor.actor, { resourceType: 'Organization', id: departmentId, active: true, name: '合成第二科室', partOf: { reference: `Organization/${w.doctor.actor.organizationId}` } })
  w.runtime.database.driver.prepare(`INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES (?,?,?,'department','other-866','合成第二科室','Synthetic')`).run(w.doctor.actor.workspaceId, w.doctor.actor.epoch, departmentId)
  w.runtime.database.driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(subject.caseId)
  const second = directIntakeResponseSchema.parse(await w.post('doctor@demo.clinmesh.local', '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId: subject.patientId, departmentId, locationId: generalLocation!.id, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { ['Patient/' + subject.patientId]: '1' })).data
  expect(second.patientId).toBe(subject.patientId)
  expect(second.caseId).not.toBe(subject.caseId)
  await disableCasePack(second.caseId, 0)
  expect(await (await w.read(subject.patientId)).json()).toEqual(original)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  expect(candidate).toBeDefined()
  const sourceEvidence = { kind: 'trigger-suggestion', candidate }
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='suggested',source_kind='trigger-suggestion',evidence_json=?,activated_at=NULL,activated_by_actor_id=NULL,revision=revision+1 WHERE workspace_id=? AND epoch=? AND patient_id=? AND binding_kind='enrollment'").run(JSON.stringify([sourceEvidence]), w.doctor.actor.workspaceId, w.doctor.actor.epoch, subject.patientId)
  const suggestion = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]!
  expect(suggestion).toMatchObject({ status: 'suggested', revision: 2 })
  const accepted = await w.confirm(subject.patientId, confirmation(second.caseId, 2))
  expect(accepted.status).toBe(200)
  const active = confirmPatientPackBindingResponseSchema.parse(await accepted.json()).data.binding
  expect(active).toMatchObject({ bindingId: suggestion.bindingId, status: 'active', revision: 3 })
  expect(active.evidence).toContainEqual(sourceEvidence)
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='exited',exited_at=?,exited_by_actor_id=?,exit_reason='合成已退出记录',affected_plans_json='[]',revision=revision+1 WHERE binding_id=?").run(active.updatedAt, w.doctor.actor.actorId, active.bindingId)
  const exited = await w.confirm(subject.patientId, confirmation(second.caseId, 4))
  expect(exited.status).toBe(200)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]).toMatchObject({ status: 'active', revision: 5 })
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET evidence_json='[{\"kind\":\"model-diagnosis\",\"arbitrary\":true}]',revision=revision+1 WHERE binding_id=?").run(active.bindingId)
  expect((await w.read(subject.patientId)).status).toBe(400)
}, 60_000)

it('患者责任所属科室的明确停用不能被全院启用绕过，科室来自责任记录', async () => {
  const w = await open()
  const subject = await startCase(w)
  const department = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(w.doctor.actor.workspaceId, w.doctor.actor.epoch)!.organization.departments.find(item => item.id === 'department-general-medicine')!
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, { subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId, organizationId: department.id, practitionerRoleId: w.doctor.actor.practitionerRoleId! }))
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode: department.code }, expectedRevision: 0 }) })
  expect(disabled.status).toBe(200)
  expect((await w.confirm(subject.patientId, { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } })).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items).toEqual([])
}, 60_000)

it('患者可读和其他就诊写权不能替代患者责任；既有患者接管责任可在无当前就诊时确认', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } }
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, body)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: w.doctor.actor.organizationId!, practitionerRoleId: w.doctor.actor.practitionerRoleId!, sourceReference: 'SyntheticEscalation/866',
  }))
  const response = await w.confirm(subject.patientId, body)
  expect(response.status, await response.clone().text()).toBe(200)
  expect(confirmPatientPackBindingResponseSchema.parse(await response.json()).data.binding.evidence.find(entry => entry.kind === 'clinician-confirm')?.responsibility).toEqual(body.responsibility)
}, 60_000)
