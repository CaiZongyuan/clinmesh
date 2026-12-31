import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { apiErrorSchema, commandResponseSchema } from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { inpatientMaterialReservationListSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { inpatientChargesSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientDrgRecordChecksSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { inpatientSurgeryCompletionPreviewSchema, inpatientSurgeryCatalogSchema, inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import {
  HospitalCatalogRepository,
  standardMedicationDoseBasis,
  standardMedicationPackageInsert,
  standardMedicationRoutes,
  standardMedicationSafety,
  syntheticInpatientSurgeryCatalog,
} from '../src/modules/hospital-catalog/index.ts'
import { seedInpatientEnvironmentFromPorts } from '../src/modules/inpatient/index.ts'
import { commandRequestHash, type ActorContext } from '../src/kernel/index.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-surgery-'))
  const password = `Test-${randomUUID()}-Aa1!`
  const options: CreateClinMeshRuntimeOptions = { authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'hospital.sqlite'), demoPassword: password,
    migrationMode: 'apply', trustedOrigins: ['http://localhost'] }
  const runtime = await createClinMeshRuntime(options)
  cleanups.push(async () => { await runtime.close(); await rm(directory, { recursive: true }) })
  async function login(name: string) {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }) })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';', 1)[0]!
  }
  async function request(cookie: string, path: string, input?: unknown, key: string = randomUUID()) {
    return runtime.app.request(path, { method: input === undefined ? 'GET' : 'POST', headers: { cookie, origin: 'http://localhost',
      'content-type': 'application/json', 'idempotency-key': key }, ...(input === undefined ? {} : { body: JSON.stringify({ input }) }) })
  }
  const registrar = await login('registrar'), doctor = await login('inpatient-doctor'), nurse = await login('ward-nurse'), cashier = await login('cashier')
  const created = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: { cookie: registrar, origin: 'http://localhost',
    'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ expectedVersions: {}, input: {
      name: '合成手术患者', gender: 'female', birthDate: '1980-01-01', identifier: `SYN-${randomUUID()}` } }) })
  const patient = (await created.json()).data.patient
  const registered = (await (await request(registrar, '/api/his/v1/inpatient/admissions', { expectedEpoch: 'epoch-1', patientId: patient.id,
    patientVersion: patient.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000 })).json()).data.admission
  const admission = (await (await request(nurse, `/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
    encounterVersion: registered.versionId, bedId: 'bed-general-1' })).json()).data.admission
  return { runtime, options, request, login, patient, admission, doctor, nurse, cashier, registrar, path: `/api/his/v1/inpatient/admissions/${admission.id}` }
}

async function previewCompletion(s: Awaited<ReturnType<typeof setup>>, input: unknown) {
  const response = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, input)
  expect(response.status, await response.clone().text()).toBe(200)
  return inpatientSurgeryCompletionPreviewSchema.parse(await response.json())
}

describe('住院手术公共 HTTP 与真实 SQLite', () => {
  it('术后补登记独立追加漏记耗材并保留完成事实，原意图恢复不重复收费', async () => {
    const s = await setup(), completed = inpatientSurgerySchema.parse(await readySurgery(s)), execution = completed.executions[0]!
    const originalProcedure = fhirResourceSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure/${execution.id}`)).json())
    const originalChecks = inpatientDrgRecordChecksSchema.parse(await (await s.request(s.doctor, `${s.path}/drg/record-checks`)).json())
    const input = { requestId: execution.requestId, expectedRequestVersion: completed.requests[0]!.version, executionId: execution.id,
      note: '术后核实漏记一只球囊', material: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 },
      expectedCharge: { id: 'charge-material-balloon', priceFen: 40000, unit: '个' } }
    const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    const material = catalog.materials.find(item => item.id === input.material.materialId)!
    if (!('chargeDefinition' in material)) throw new Error('Synthetic material must be billable')
    input.expectedCharge.id = material.chargeDefinition.id
    const key = randomUUID(), response = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input, key)
    expect(response.status, await response.clone().text()).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await response.json()), result = receipt.data.executions[0]!
    expect(result).toMatchObject({ id: execution.id, performedAt: execution.performedAt, completedAt: execution.completedAt,
      materialHistory: [{ recordingKind: 'postoperative-addendum', note: input.note, quantity: 1, amountFen: 40000,
        recordedBy: expect.any(String), practitionerRoleId: expect.any(String), recordedAt: expect.any(String) }] })
    expect(receipt.data.requests[0]).toMatchObject({ status: 'completed', version: input.expectedRequestVersion + 1 })
    expect(receipt.data.inProgress).toEqual([])
    expect(fhirResourceSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure/${execution.id}`)).json())).toEqual(originalProcedure)
    expect(inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input, key)).json())).toEqual(receipt)
    const recovered = commandReceiptLookupSchema.parse(await (await s.request(s.doctor,
      `/api/his/v1/command-receipts?operationId=inpatient.surgery.supplement-material&idempotencyKey=${key}`)).json())
    expect(recovered.status).toBe('completed')
    expect(inpatientSurgeryResponseSchema.parse(recovered.response)).toEqual(receipt)
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(charges.chargesFen).toBe(240000)
    expect(charges.charges.filter(item => item.kind === 'surgery')).toHaveLength(1)
    expect(charges.charges.filter(item => item.kind === 'material')).toHaveLength(1)
    const checks = inpatientDrgRecordChecksSchema.parse(await (await s.request(s.doctor, `${s.path}/drg/record-checks`)).json())
    expect(checks.fingerprint).not.toBe(originalChecks.fingerprint)
    expect(checks.usage).toContainEqual(expect.objectContaining({ materialId: 'hospital-material-balloon', actualQuantity: 1, usedFen: 40000 }))
    const audit = fhirResourceSchema.parse(await (await s.request(s.doctor, `/fhir/R5/AuditEvent/${receipt.auditId}`)).json())
    expect(JSON.stringify(audit)).toContain(`InpatientSurgeryMaterial/${result.materials[0]!.id}`)
    const second = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...input, expectedRequestVersion: receipt.data.requests[0]!.version })
    expect(second.status).toBe(200)
    const twice = inpatientSurgeryResponseSchema.parse(await second.json()).data.executions[0]!
    expect(twice.materials).toHaveLength(2)
    expect(twice.materialHistory[0]).toEqual(result.materialHistory[0])
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(280000)
  })

  it('术后补登记连续更正数量和耗材后仍保留补登记性质、原记录及费用关联', async () => {
    const s = await setup(), completed = inpatientSurgerySchema.parse(await readySurgery(s)), execution = completed.executions[0]!
    const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    const balloon = catalog.materials.find(item => item.id === 'hospital-material-balloon')!
    if (!('chargeDefinition' in balloon)) throw new Error('Synthetic balloon must be billable')
    const supplemented = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, {
      requestId: execution.requestId, expectedRequestVersion: completed.requests[0]!.version, executionId: execution.id,
      material: { materialId: balloon.id, catalogVersion: 1, quantity: 1 }, note: '合成术后核实漏记球囊',
      expectedCharge: { id: balloon.chargeDefinition.id, priceFen: 40000, unit: '个' },
    })
    expect(supplemented.status).toBe(200)
    let state = inpatientSurgeryResponseSchema.parse(await supplemented.json()).data
    for (const replacement of [
      { materialId: balloon.id, catalogVersion: 1, quantity: 2 },
      { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1 },
    ]) {
      const original = state.executions[0]!.materialHistory.find(use => use.correction === null)!
      const note = `合成复核更正为 ${replacement.materialId} × ${replacement.quantity}`
      const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
        requestId: execution.requestId, expectedRequestVersion: state.requests[0]!.version, executionId: execution.id,
        materialUseId: original.id, replacement, note,
      })
      expect(corrected.status).toBe(200)
      state = inpatientSurgeryResponseSchema.parse(await corrected.json()).data
      const current = state.executions[0]!, replacementId = current.materials[0]!.id
      expect(current.materials).toHaveLength(1)
      expect(current.materialHistory.find(use => use.id === replacementId)).toMatchObject({
        recordingKind: 'postoperative-addendum', item: { id: replacement.materialId }, quantity: replacement.quantity,
        note, amountFen: 80000, correction: null,
      })
      expect(current.materialHistory.find(use => use.id === original.id)).toMatchObject({ ...original,
        correction: { replacementMaterialUseId: replacementId, originalChargeId: original.chargeId, note },
      })
      expect(current).toMatchObject({ id: execution.id, performedAt: execution.performedAt, completedAt: execution.completedAt })
      expect(state.requests[0]!.status).toBe('completed')
    }
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
    expect(state.executions[0]!.materialHistory).toHaveLength(3)
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(charges.charges.filter(charge => charge.kind === 'surgery')).toHaveLength(1)
    expect(charges.chargesFen).toBe(280000)
  })

  it('术后补登记核对完成状态、归属、岗位和计费依据，失败不留下部分使用或费用', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const input = { requestId: request.id, expectedRequestVersion: request.version, executionId: 'synthetic-missing-execution',
      note: '术后补登记边界核对', material: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 },
      expectedCharge: { id: 'hospital-charge-material-balloon', priceFen: 40000, unit: '个' } }
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input)).status).toBe(409)
    const completed = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/execute`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      materials: [], note: '合成完成原手术' })).json()).data
    Object.assign(input, { expectedRequestVersion: completed.requests[0]!.version, executionId: completed.executions[0]!.id })
    expect((await s.request(s.nurse, `${s.path}/surgeries/supplement-material`, input)).status).toBe(403)
    for (const invalid of [
      { ...input, executionId: 'synthetic-other-execution' }, { ...input, requestId: 'synthetic-other-request' },
      { ...input, expectedRequestVersion: request.version }, { ...input, material: { ...input.material, catalogVersion: 99 } },
      { ...input, material: { ...input.material, materialId: 'hospital-material-cv-60' } },
      { ...input, expectedCharge: { ...input.expectedCharge, priceFen: 1 } }, { ...input, expectedCharge: { ...input.expectedCharge, unit: '盒' } },
    ]) expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, invalid)).status).toBeGreaterThanOrEqual(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...input, note: ' ' })).status).toBe(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...input, material: { ...input.material, quantity: 0 } })).status).toBe(400)
    expect((await s.runtime.app.request(`${s.path}/surgeries/supplement-material`, { method: 'POST', headers: {
      cookie: s.doctor, origin: 'https://untrusted.example', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input }) })).status).toBe(403)
    const beforeFees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    const key = randomUUID()
    s.runtime.database.driver.exec("CREATE TRIGGER fail_addendum_charge BEFORE INSERT ON inpatient_charge WHEN NEW.kind='material' BEGIN SELECT RAISE(ABORT,'synthetic addendum failure'); END;")
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input, key)).status).toBe(500)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(completed)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())).toEqual(beforeFees)
    s.runtime.database.driver.exec('DROP TRIGGER fail_addendum_charge')
    const results = await Promise.all([s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input, key),
      s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input)])
    expect(results.map(result => result.status).sort()).toEqual([200, 409])
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(240000)
  })

  it('术后补登记显式消耗有效预留，沿冻结价格且不重新占用已释放预留', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const created = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
      requestId: request.id, materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 3, reason: '合成预留三只球囊' })
    expect(created.status).toBe(200)
    const reserved = inpatientMaterialReservationListSchema.parse((await created.json()).data).reservations[0]!
    const completed = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/execute`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, materials: [], note: '合成完成原手术' })).json()).data
    s.runtime.database.driver.exec("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.chargeDefinition.priceFen',50000) WHERE item_id='hospital-material-balloon'")
    const input = { requestId: request.id, expectedRequestVersion: completed.requests[0]!.version, executionId: completed.executions[0]!.id,
      note: '合成术后核实原预留球囊漏记', material: { materialId: reserved.materialId, catalogVersion: 1, quantity: 1,
        reservationId: reserved.id, expectedReservationVersion: reserved.version }, expectedCharge: { id: 'hospital-charge-material-balloon', priceFen: 40000, unit: '个' } }
    const frozen = z.object({ snapshot: z.string() }).parse(s.runtime.database.driver.prepare(
      'SELECT material_snapshot_json AS snapshot FROM inpatient_material_reservation WHERE reservation_id=?').get(reserved.id)).snapshot
    s.runtime.database.driver.prepare('UPDATE inpatient_material_reservation SET material_snapshot_json=NULL WHERE reservation_id=?').run(reserved.id)
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input)).status).toBe(409)
    s.runtime.database.driver.prepare('UPDATE inpatient_material_reservation SET material_snapshot_json=? WHERE reservation_id=?').run(frozen, reserved.id)
    for (const [field, value] of [['unit', '盒'], ['id', 'synthetic-new-charge']] as const) {
      s.runtime.database.driver.prepare("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,?,?) WHERE item_id='hospital-material-balloon'")
        .run(`$.chargeDefinition.${field}`, value)
      const rejected = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...input, expectedCharge: { ...input.expectedCharge, [field]: value } })
      expect(rejected.status).toBe(409)
      expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(200000)
      expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]).toEqual(reserved)
      s.runtime.database.driver.prepare("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,?,?) WHERE item_id='hospital-material-balloon'")
        .run(`$.chargeDefinition.${field}`, input.expectedCharge[field])
    }
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...input,
      material: { ...input.material, expectedReservationVersion: reserved.version + 1 } })).status).toBe(409)
    const response = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, input)
    expect(response.status, await response.clone().text()).toBe(200)
    const supplemented = inpatientSurgeryResponseSchema.parse(await response.json()).data
    expect(supplemented.executions[0]!.materials[0]).toMatchObject({ quantity: 1, amountFen: 40000 })
    let reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    expect(reservations.reservations[0]).toMatchObject({ status: 'reserved', consumedQuantity: 1, remainingQuantity: 2, version: reserved.version + 1 })
    expect((await s.request(s.doctor, `${s.path}/material-reservations/${reserved.id}/release`, {
      encounterVersion: reservations.encounterVersion, reason: '合成关闭剩余预留' })).status).toBe(200)
    reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const released = reservations.reservations[0]!, current = { ...input, expectedRequestVersion: supplemented.requests[0]!.version,
      material: { ...input.material, expectedReservationVersion: released.version } }
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, current)).status).toBe(409)
    const additional = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, { ...current,
      material: { materialId: reserved.materialId, catalogVersion: 1, quantity: 1 }, expectedCharge: { ...input.expectedCharge, priceFen: 50000 } })
    expect(additional.status).toBe(200)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]).toEqual(released)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(290000)
  })

  it.each(['settled', 'archived', 'departed'] as const)('术后补登记拒绝 %s 住院，保留原手术及费用', async state => {
    const s = await setup(), completed = inpatientSurgerySchema.parse(await readySurgery(s)), execution = completed.executions[0]!
    s.runtime.database.driver.prepare(`UPDATE inpatient_admission SET ${state === 'settled' ? "financial_status='settled'" : state === 'archived' ? "record_status='archived'" : "status='departed'"} WHERE admission_id=?`).run(s.admission.id)
    const response = await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, {
      requestId: execution.requestId, expectedRequestVersion: completed.requests[0]!.version, executionId: execution.id, note: '冻结边界补登记应失败',
      material: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 }, expectedCharge: { id: 'hospital-charge-material-balloon', priceFen: 40000, unit: '个' } })
    expect(response.status).toBe(409)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(completed)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(200000)
  })

  it('同耗材的两笔原使用分别更正，共用预留变化后拒绝旧依据并保留首笔结果', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const reservationResponse = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
      requestId: request.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 4, reason: '合成同台两笔分别使用' })
    expect(reservationResponse.status).toBe(200)
    const reservationId = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await reservationResponse.json()).data.reservations[0]!.id
    const readReservation = async () => inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations.find(item => item.id === reservationId)!
    let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成分笔使用开始',
    })).json()).data
    const executionId = state.inProgress[0]!.id
    for (const note of ['合成第一笔植入', '合成第二笔植入']) {
      const reservation = await readReservation()
      const recorded = await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
        requestId: request.id, expectedRequestVersion: state.requests[0]!.version, executionId, note,
        material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1,
          reservationId, expectedReservationVersion: reservation.version },
      })
      expect(recorded.status).toBe(200)
      state = inpatientSurgeryResponseSchema.parse(await recorded.json()).data
    }
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: request.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '合成两笔实际使用核实完成',
    })
    expect(completed.status).toBe(200)
    state = inpatientSurgeryResponseSchema.parse(await completed.json()).data
    const [first, second] = state.executions[0]!.materialHistory
    expect(first!.id).not.toBe(second!.id)
    const reviewed = await readReservation()
    const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      requestId: request.id, expectedRequestVersion: state.requests[0]!.version, executionId,
      materialUseId: first!.id, note: '合成第一笔重复登记，撤销但保留第二笔',
    })
    expect(corrected.status).toBe(200)
    state = inpatientSurgeryResponseSchema.parse(await corrected.json()).data
    expect(state.executions[0]!.materials.map(use => use.id)).toEqual([second!.id])
    const input = { requestId: request.id, expectedRequestVersion: state.requests[0]!.version, executionId,
      materialUseId: second!.id, note: '合成第二笔核实原用量并保留关联', replacement: {
        materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reservationId, expectedReservationVersion: reviewed.version,
      } }
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(fees.chargesFen).toBe(280000)
    const stale = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, input)
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('INPATIENT_RESERVATION_CONFLICT')
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())).toEqual(fees)
    const current = await readReservation()
    expect(current).toMatchObject({ consumedQuantity: 1, version: reviewed.version + 1 })
    const rechecked = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      ...input, replacement: { ...input.replacement, expectedReservationVersion: current.version },
    })
    expect(rechecked.status).toBe(200)
    const result = inpatientSurgeryResponseSchema.parse(await rechecked.json()).data.executions[0]!
    expect(result.materialHistory).toHaveLength(3)
    expect(result.materialHistory.find(use => use.id === first!.id)?.correction?.replacementMaterialUseId).toBeNull()
    expect(result.materialHistory.find(use => use.id === second!.id)?.correction?.replacementMaterialUseId).toBe(result.materials[0]!.id)
    expect(result.materialHistory.find(use => use.id === result.materials[0]!.id)?.reservationId).toBe(reservationId)
    expect(result.materials[0]).toMatchObject({ quantity: 1, amountFen: 80000 })
    expect((await readReservation()).consumedQuantity).toBe(1)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(280000)
  })
  it('术后两笔连续更正分别保留原记录，第二笔冲突不回滚首笔，重启后原回执不重复冲正', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const completed = await s.request(s.doctor, `${s.path}/surgeries/execute`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      materials: [{ materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2 },
        { materialId: 'hospital-material-catheter', catalogVersion: 1, quantity: 3 }], note: '合成术后两笔实际使用',
    })
    expect(completed.status).toBe(200)
    const before = inpatientSurgeryResponseSchema.parse(await completed.json()).data, execution = before.executions[0]!
    const [suture, catheter] = execution.materialHistory
    const common = { requestId: request.id, executionId: execution.id, expectedRequestVersion: before.requests[0]!.version }
    const firstInput = { ...common, materialUseId: suture!.id, note: '合成核对缝线实际一件',
      replacement: { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1 } }
    const firstKey = randomUUID(), firstResponse = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, firstInput, firstKey)
    expect(firstResponse.status).toBe(200)
    const first = inpatientSurgeryResponseSchema.parse(await firstResponse.json())
    expect(first.data.requests[0]!.version).toBe(common.expectedRequestVersion + 1)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(217000)
    const secondInput = { ...common, materialUseId: catheter!.id, note: '合成逐项覆盖：导管本笔重复登记应撤销' }
    const stale = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, secondInput)
    expect(stale.status).toBe(409)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(first.data)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(217000)
    const secondKey = randomUUID(), reviewedSecond = { ...secondInput, expectedRequestVersion: first.data.requests[0]!.version }
    const secondResponse = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, reviewedSecond, secondKey)
    expect(secondResponse.status).toBe(200)
    const second = inpatientSurgeryResponseSchema.parse(await secondResponse.json()), after = second.data.executions[0]!
    expect(after.materials).toHaveLength(1)
    expect(after.materials[0]).toMatchObject({ item: { id: 'hospital-material-suture' }, quantity: 1, amountFen: 2000 })
    expect(after.materialHistory).toHaveLength(3)
    expect(after.materialHistory.find(use => use.id === suture!.id)).toMatchObject({ quantity: 2, amountFen: 4000,
      correction: { note: firstInput.note, replacementMaterialUseId: after.materials[0]!.id } })
    expect(after.materialHistory.find(use => use.id === catheter!.id)).toMatchObject({ quantity: 3, amountFen: 15000,
      correction: { note: secondInput.note, replacementMaterialUseId: null } })
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(fees.chargesFen).toBe(202000)
    expect(fees.charges).toHaveLength(6)
    for (const use of [suture!, catheter!]) {
      expect(fees.charges.filter(charge => charge.reversalOf === use.chargeId)).toHaveLength(1)
    }
    await s.runtime.close()
    const reopened = await createClinMeshRuntime(s.options)
    cleanups.push(() => reopened.close())
    const invoke = (path: string, input?: unknown, key = randomUUID(), cookie = s.doctor) => reopened.app.request(path, {
      method: input === undefined ? 'GET' : 'POST', headers: { cookie, origin: 'http://localhost',
        'content-type': 'application/json', 'idempotency-key': key }, ...(input === undefined ? {} : { body: JSON.stringify({ input }) }),
    })
    for (const [input, key, receipt] of [[firstInput, firstKey, first], [reviewedSecond, secondKey, second]] as const) {
      const lookup = await invoke(`/api/his/v1/command-receipts?operationId=inpatient.surgery.correct-material&idempotencyKey=${key}`)
      expect(lookup.status).toBe(200)
      expect((await lookup.json()).response).toEqual(receipt)
      expect(inpatientSurgeryResponseSchema.parse(await (await invoke(`${s.path}/surgeries/correct-material`, input, key)).json())).toEqual(receipt)
    }
    expect(inpatientSurgerySchema.parse(await (await invoke(`${s.path}/surgeries`)).json())).toEqual(second.data)
    expect(inpatientChargesSchema.parse(await (await invoke(`${s.path}/charges`, undefined, randomUUID(), s.cashier)).json())).toEqual(fees)
    expect(fhirBundleSchema.parse(await (await invoke(`/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()).total).toBe(1)
  })
  it('双耗材第二项无效时整台无事实，修正后仅执行一次并由原回执恢复', async () => {
    const s = await setup(), state = await readySurgery(s, false), row = state.requests[0]
    const input = { requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      materials: [{ materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2 },
        { materialId: 'hospital-material-catheter', catalogVersion: 1, quantity: 3 }], note: '合成双材一次整台补录' }
    for (const materials of [
      [input.materials[0], { ...input.materials[1], catalogVersion: 999 }],
      [input.materials[0], { ...input.materials[1], quantity: 0 }],
    ]) {
      const response = await s.request(s.doctor, `${s.path}/surgeries/execute`, { ...input, materials })
      expect(response.status).toBe(materials[1]!.quantity === 0 ? 400 : 409)
      expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
      expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toEqual([])
      expect(fhirBundleSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()).total).toBe(0)
    }
    const key = randomUUID(), response = await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)
    expect(response.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await response.json())
    expect(receipt.data.executions[0]!.materials.map(use => [use.item.id, use.quantity, use.amountFen])).toEqual([
      ['hospital-material-suture', 2, 4000], ['hospital-material-catheter', 3, 15000],
    ])
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(219000)
    const recovered = await s.request(s.doctor, `/api/his/v1/command-receipts?operationId=inpatient.surgery.execute&idempotencyKey=${key}`)
    expect(recovered.status).toBe(200)
    expect((await recovered.json()).response).toEqual(receipt)
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)).json()).toEqual(receipt)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).executions).toHaveLength(1)
    expect(fhirBundleSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()).total).toBe(1)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toHaveLength(3)
  })
  it('两项释放中的第二项版本过期时整台无部分变更；重新预览后仅释放明确两项，第三项保留', async () => {
    const s = await setup(), ready = await readySurgery(s, false), row = ready.requests[0]
    for (const materialId of ['hospital-material-stent', 'hospital-material-balloon', 'hospital-material-catheter']) {
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: ready.encounterVersion,
        requestId: row.id, materialId, catalogVersion: 1, quantity: 3, reason: '合成三项剩余预留' })).status).toBe(200)
    }
    let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始双材核实',
    })).json()).data
    for (const materialId of ['hospital-material-stent', 'hospital-material-balloon']) {
      const reservation = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
        .reservations.find(item => item.materialId === materialId)!
      state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
        requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId: state.inProgress[0]!.id, note: '合成已用一件',
        material: { materialId, catalogVersion: 1, quantity: 1, reservationId: reservation.id, expectedReservationVersion: reservation.version },
      })).json()).data
    }
    const reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const execution = state.inProgress[0]!, selected = reservations.reservations.filter(item => item.materialId !== 'hospital-material-catheter')
    const common = { requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId: execution.id, note: '合成明确释放支架与球囊，导管保留' }
    const draft = { finalMaterials: execution.materialHistory.map(use => ({ materialId: use.item.id, catalogVersion: 1, quantity: use.quantity,
      materialUseIds: [use.id], reservationId: use.reservationId!, expectedReservationVersion: reservations.reservations.find(item => item.id === use.reservationId)!.version })),
      releaseReservations: selected.map(item => ({ reservationId: item.id, expectedReservationVersion: item.version })) }
    const preview = await previewCompletion(s, { ...common, ...draft })
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    const stale = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common, reconciliation: { ...draft,
      expectedFingerprint: preview.fingerprint, releaseReservations: draft.releaseReservations.map((item, index) => index === 1
        ? { ...item, expectedReservationVersion: item.expectedReservationVersion - 1 } : item) } })
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('INPATIENT_SURGERY_REVIEW_CONFLICT')
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())).toEqual(reservations)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())).toEqual(charges)
    const refreshed = await previewCompletion(s, { ...common, ...draft }), key = randomUUID()
    const input = { ...common, reconciliation: { ...draft, expectedFingerprint: refreshed.fingerprint } }
    const response = await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)
    expect(response.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await response.json())
    const after = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    for (const item of selected) expect(after.reservations.find(value => value.id === item.id)).toMatchObject({ status: 'released', consumedQuantity: 1, remainingQuantity: 0 })
    const unselected = reservations.reservations.find(item => item.materialId === 'hospital-material-catheter')!
    expect(after.reservations.find(item => item.id === unselected.id)).toEqual(unselected)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(320000)
    expect((await (await s.request(s.doctor, `/api/his/v1/command-receipts?operationId=inpatient.surgery.complete&idempotencyKey=${key}`)).json()).response).toEqual(receipt)
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).json()).toEqual(receipt)
    expect(fhirBundleSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()).total).toBe(1)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toHaveLength(3)
  })
  it('同一预留的不同冻结快照分别核实，保持原用量、费用与未选余量', async () => {
    const { s, state, reservation } = await surgeryWithDistinctReservationSnapshots()
    const execution = state.inProgress[0]!
    const common = { requestId: execution.requestId, expectedRequestVersion: state.requests[0]!.version,
      executionId: execution.id, note: '按各笔原冻结依据核实最终总量' }
    const draft = { finalMaterials: execution.materials.map(use => ({ materialId: use.item.id, catalogVersion: use.item.version,
      quantity: use.quantity, materialUseIds: [use.id], reservationId: reservation.id, expectedReservationVersion: reservation.version })), releaseReservations: [] }
    const preview = await previewCompletion(s, { ...common, ...draft })
    expect(preview.materialDeltaFen).toBe(0)
    expect(preview.materials.map(item => item.item.display)).toEqual(execution.materials.map(use => use.item.display))
    const response = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common,
      reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })
    expect(response.status).toBe(200)
    expect(inpatientSurgeryResponseSchema.parse(await response.json()).data.executions[0]!.materialHistory).toEqual(execution.materialHistory)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(440000)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0])
      .toMatchObject({ status: 'reserved', consumedQuantity: 3, remainingQuantity: 2 })
  })
  it('同一耗尽预留跨冻结依据先减后增，按净量核实且整笔失败不留部分更正', async () => {
    const { s, state, reservation } = await surgeryWithDistinctReservationSnapshots(3)
    const execution = state.inProgress[0]!
    const common = { requestId: execution.requestId, expectedRequestVersion: state.requests[0]!.version,
      executionId: execution.id, note: '首笔增至两枚，第二笔减为一枚，合计仍为三枚' }
    const draft = { finalMaterials: execution.materials.map((use, index) => ({ materialId: use.item.id, catalogVersion: use.item.version,
      quantity: index === 0 ? 2 : 1, materialUseIds: [use.id], reservationId: reservation.id, expectedReservationVersion: reservation.version })),
      releaseReservations: [{ reservationId: reservation.id, expectedReservationVersion: reservation.version }] }
    const beforeCharges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    const preview = await previewCompletion(s, { ...common, ...draft })
    expect(preview.materials.map(row => row.deltaQuantity)).toEqual([1, -1])
    expect(preview.materialDeltaFen).toBe(0)
    const input = { ...common, reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } }, key = randomUUID()
    s.runtime.database.driver.exec("CREATE TRIGGER fail_snapshot_completion BEFORE INSERT ON inpatient_charge WHEN NEW.kind='surgery' BEGIN SELECT RAISE(ABORT,'synthetic completion failure'); END;")
    expect((await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).status).toBe(500)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())).toEqual(beforeCharges)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]).toEqual(reservation)
    s.runtime.database.driver.exec('DROP TRIGGER fail_snapshot_completion')
    const response = await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)
    expect(response.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await response.json()), completed = receipt.data.executions[0]!
    expect(completed.materials.filter(use => use.item.display === execution.materials[0]!.item.display).reduce((sum, use) => sum + use.quantity, 0)).toBe(2)
    expect(completed.materials.filter(use => use.item.display === execution.materials[1]!.item.display).reduce((sum, use) => sum + use.quantity, 0)).toBe(1)
    expect(completed.materialHistory.find(use => use.id === execution.materials[0]!.id)).toEqual(execution.materialHistory[0])
    expect(completed.materialHistory.find(use => use.id === execution.materials[1]!.id)!.correction).not.toBeNull()
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(440000)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0])
      .toMatchObject({ status: 'replaced', consumedQuantity: 3, remainingQuantity: 0, releaseReason: common.note })
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).json()).toEqual(receipt)
  })
  it('同一预留按合计余量拒绝多行超用、相同冻结依据重复和不同依据合并', async () => {
    const { s, state, reservation } = await surgeryWithDistinctReservationSnapshots()
    const execution = state.inProgress[0]!
    const rows = execution.materials.map(use => ({ materialId: use.item.id, catalogVersion: use.item.version,
      quantity: use.quantity, materialUseIds: [use.id], reservationId: reservation.id, expectedReservationVersion: reservation.version }))
    const invalidLists = [
      rows.map(row => ({ ...row, quantity: 3 })),
      [...rows, { ...rows[0]!, quantity: 1, materialUseIds: [] }],
      [{ ...rows[0]!, quantity: 3, materialUseIds: execution.materials.map(use => use.id) }],
    ]
    for (const finalMaterials of invalidLists) {
      const response = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { requestId: execution.requestId,
        expectedRequestVersion: state.requests[0]!.version, executionId: execution.id, note: '合成无效总量核实', finalMaterials, releaseReservations: [] })
      expect(response.status).toBe(409)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('INPATIENT_SURGERY_REVIEW_CONFLICT')
    }
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(state)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]).toEqual(reservation)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(240000)
  })
  it.each([
    { quantities: [2, 3], deltaFen: 160000, consumed: 5, totalFen: 600000 },
    { quantities: [0, 0], deltaFen: -240000, consumed: 0, totalFen: 200000 },
  ])('同一预留不同冻结依据核实最终 $quantities，只记本次净差额', async ({ quantities, deltaFen, consumed, totalFen }) => {
    const { s, state, reservation } = await surgeryWithDistinctReservationSnapshots()
    const execution = state.inProgress[0]!
    const common = { requestId: execution.requestId, expectedRequestVersion: state.requests[0]!.version,
      executionId: execution.id, note: '合成不同冻结依据的最终真实总量' }
    const draft = { finalMaterials: execution.materials.map((use, index) => ({ materialId: use.item.id, catalogVersion: use.item.version,
      quantity: quantities[index], materialUseIds: [use.id], reservationId: reservation.id, expectedReservationVersion: reservation.version })), releaseReservations: [] }
    const preview = await previewCompletion(s, { ...common, ...draft })
    expect(preview.materialDeltaFen).toBe(deltaFen)
    const response = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common,
      reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })
    expect(response.status).toBe(200)
    const completed = inpatientSurgeryResponseSchema.parse(await response.json()).data.executions[0]!
    expect(completed.materials.reduce((sum, use) => sum + use.quantity, 0)).toBe(consumed)
    expect(completed.materialHistory.every(use => use.quantity > 0)).toBe(true)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(totalFen)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0])
      .toMatchObject({ status: consumed === 5 ? 'replaced' : 'reserved', consumedQuantity: consumed, remainingQuantity: 5 - consumed, releaseReason: null })
  })
  it.each([0, 2])('无逐笔事件时核实最终 %i 件，预览后只提交实际差额并恢复原回执', async quantity => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    const running = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始',
    })).json()).data
    const common = { requestId: row.id, expectedRequestVersion: running.requests[0]!.version,
      executionId: running.inProgress[0]!.id, note: '核实最终真实用量' }
    const reconciliation = { finalMaterials: [
      { materialId: 'hospital-material-stent', catalogVersion: 1, quantity, materialUseIds: [] },
      { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 0, materialUseIds: [] },
    ], releaseReservations: [] }
    const preview = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { ...common, ...reconciliation })
    expect(preview.status).toBe(200)
    const reviewed = inpatientSurgeryCompletionPreviewSchema.parse(await preview.json())
    expect(reviewed).toMatchObject({ materialDeltaFen: quantity === 0 ? 0 : 160000, procedureAmountFen: 200000, totalDeltaFen: quantity === 0 ? 200000 : 360000 })
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(0)
    const input = { ...common, reconciliation: { ...reconciliation, expectedFingerprint: reviewed.fingerprint } }, key = randomUUID()
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)
    expect(completed.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await completed.json())
    expect(receipt.data.executions[0]!.materials).toEqual(quantity === 0 ? [] : [expect.objectContaining({ quantity: 2, amountFen: 160000 })])
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).json()).toEqual(receipt)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(quantity === 0 ? 200000 : 360000)
  })
  it.each([0, 1, 3])('已有更正后按净实际量核实最终 %i 件，未选预留保留', async quantity => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    for (const materialId of ['hospital-material-stent', 'hospital-material-balloon'])
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
        requestId: row.id, materialId, catalogVersion: 1, quantity: 5, reason: '合成原计划预留' })).status).toBe(200)
    let reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const reserved = reservations.reservations.find(item => item.materialId === 'hospital-material-stent')!
    let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始',
    })).json()).data
    const executionId = state.inProgress[0]!.id
    state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '原误录三枚',
      material: { materialId: reserved.materialId, catalogVersion: 1, quantity: 3, reservationId: reserved.id, expectedReservationVersion: reserved.version },
    })).json()).data
    reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '已更正为两枚', materialUseId: state.inProgress[0]!.materials[0]!.id,
      replacement: { materialId: reserved.materialId, catalogVersion: 1, quantity: 2, reservationId: reserved.id,
        expectedReservationVersion: reservations.reservations.find(item => item.id === reserved.id)!.version },
    })).json()).data
    reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const visible = reservations.reservations.find(item => item.id === reserved.id)!, other = reservations.reservations.find(item => item.id !== reserved.id)!
    const common = { requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '核实最终用量' }
    const draft = { finalMaterials: [{ materialId: reserved.materialId, catalogVersion: 1, quantity,
      materialUseIds: state.inProgress[0]!.materials.map(item => item.id), reservationId: reserved.id, expectedReservationVersion: visible.version }], releaseReservations: [] }
    if (quantity === 1) {
      for (const materialUseIds of [[], [draft.finalMaterials[0]!.materialUseIds[0], draft.finalMaterials[0]!.materialUseIds[0]], [state.inProgress[0]!.materialHistory[0]!.id]]) {
        const rejected = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, {
          ...common, ...draft, finalMaterials: [{ ...draft.finalMaterials[0], materialUseIds }],
        })
        expect(rejected.status).toBe(409)
        expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INPATIENT_SURGERY_REVIEW_CONFLICT')
      }
    }
    const previewResponse = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { ...common, ...draft })
    expect(previewResponse.status).toBe(200)
    const preview = inpatientSurgeryCompletionPreviewSchema.parse(await previewResponse.json())
    expect(preview.materialDeltaFen).toBe(({ 0: -160000, 1: -80000, 3: 80000 })[quantity])
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common, reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })
    expect(completed.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await completed.json()), result = receipt.data.executions[0]!
    expect(result.materials.reduce((sum, item) => sum + item.quantity, 0)).toBe(quantity)
    expect(result.materialHistory[0]).toEqual(state.inProgress[0]!.materialHistory[0])
    const after = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    expect(after.reservations.find(item => item.id === reserved.id)).toMatchObject({ status: 'reserved', consumedQuantity: quantity, remainingQuantity: 5 - quantity })
    expect(after.reservations.find(item => item.id === other.id)).toEqual(other)
    expect(receipt.warnings.join(' ')).toContain(other.id)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(({ 0: 200000, 1: 280000, 3: 440000 })[quantity])
  })
  it('多候选预留必须明确引用，只释放选中本计划项；目录变化拒绝旧审阅且故障整笔回滚', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    const another = (await readySurgery(s, false)).requests.find((item: { id: string }) => item.id !== row.id)
    for (const requestId of [row.id, row.id, another.id, undefined])
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
        ...(requestId ? { requestId } : {}), materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 3, reason: '合成多候选隔离' })).status).toBe(200)
    const reservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const selected = reservations.reservations.find(item => item.requestId === row.id)!, cross = reservations.reservations.find(item => item.requestId === another.id)!
    const running = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始',
    })).json()).data
    const common = { requestId: row.id, expectedRequestVersion: running.requests.find(item => item.id === row.id)!.version,
      executionId: running.inProgress[0]!.id, note: '本次只使用并释放明确选中的原预留' }
    const draft = { finalMaterials: [{ materialId: selected.materialId, catalogVersion: 1, quantity: 1, materialUseIds: [],
      reservationId: selected.id, expectedReservationVersion: selected.version }],
      releaseReservations: [{ reservationId: selected.id, expectedReservationVersion: selected.version }] }
    expect((await s.request(s.nurse, `${s.path}/surgeries/preview-completion`, { ...common, ...draft })).status).toBe(403)
    expect((await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { ...common, ...draft,
      releaseReservations: [{ reservationId: cross.id, expectedReservationVersion: cross.version }] })).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { ...common, ...draft,
      finalMaterials: [{ ...draft.finalMaterials[0], reservationId: cross.id, expectedReservationVersion: cross.version }] })).status).toBe(409)
    const preview = await previewCompletion(s, { ...common, ...draft })
    s.runtime.database.driver.exec("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.chargeDefinition.priceFen',90000) WHERE item_id='hospital-material-stent'")
    const stale = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common, reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('INPATIENT_SURGERY_REVIEW_CONFLICT')
    const refreshed = await previewCompletion(s, { ...common, ...draft })
    expect(refreshed.materialDeltaFen).toBe(80000)
    const input = { ...common, reconciliation: { ...draft, expectedFingerprint: refreshed.fingerprint } }, key = randomUUID()
    s.runtime.database.driver.exec("CREATE TRIGGER fail_final_surgery BEFORE INSERT ON inpatient_charge WHEN NEW.kind='surgery' BEGIN SELECT RAISE(ABORT,'synthetic final failure'); END;")
    expect((await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).status).toBe(500)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(running)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())).toEqual(reservations)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toEqual([])
    expect((await s.request(s.doctor, `/api/his/v1/command-receipts?operationId=inpatient.surgery.complete&idempotencyKey=${key}`)).status).toBe(404)
    s.runtime.database.driver.exec('DROP TRIGGER fail_final_surgery')
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)
    expect(completed.status).toBe(200)
    const result = inpatientSurgeryResponseSchema.parse(await completed.json())
    const recovered = await (await s.request(s.doctor, `/api/his/v1/command-receipts?operationId=inpatient.surgery.complete&idempotencyKey=${key}`)).json()
    expect(recovered.response).toEqual(result)
    const after = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    expect(after.reservations.find(item => item.id === selected.id)).toMatchObject({ status: 'released', consumedQuantity: 1, remainingQuantity: 0, priceFen: 80000 })
    for (const item of reservations.reservations.filter(item => item.id !== selected.id)) expect(after.reservations.find(value => value.id === item.id)).toEqual(item)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(280000)
  })
  it('减少使用保留历史冻结价；已有财务冲正时预览与提交均不重复退款', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始',
    })).json()).data
    const executionId = state.inProgress[0]!.id
    state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '合成原使用两枚',
      material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2 },
    })).json()).data
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()), charge = charges.charges[0]!
    expect((await s.request(s.cashier, `${s.path}/charges/reverse`, { chargeId: charge.id, expectedChargeVersion: charge.version, reason: '先办理财务精确冲正' })).status).toBe(200)
    s.runtime.database.driver.exec("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.version',2,'$.chargeDefinition.priceFen',90000) WHERE item_id='hospital-material-stent'")
    const common = { requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId, note: '核实原实际使用应为一枚' }
    const draft = { finalMaterials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1,
      materialUseIds: state.inProgress[0]!.materials.map(item => item.id) }], releaseReservations: [] }
    const response = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, { ...common, ...draft })
    expect(response.status).toBe(200)
    const preview = inpatientSurgeryCompletionPreviewSchema.parse(await response.json())
    expect(preview).toMatchObject({ materialDeltaFen: 80000, totalDeltaFen: 280000 })
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, { ...common, reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })
    expect(completed.status).toBe(200)
    const execution = inpatientSurgeryResponseSchema.parse(await completed.json()).data.executions[0]!
    expect(execution.materials[0]).toMatchObject({ quantity: 1, amountFen: 80000, item: { version: 1 } })
    const after = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(after.charges.filter(item => item.reversalOf === charge.id)).toHaveLength(1)
    expect(after.chargesFen).toBe(280000)
  })
  it('旧预留缺少快照时只沿原使用恢复依据，无使用依据不按现行目录猜单位', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    for (const materialId of ['hospital-material-stent', 'hospital-material-balloon'])
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
        requestId: row.id, materialId, catalogVersion: 1, quantity: 3, reason: '合成历史预留依据' })).status).toBe(200)
    const reserved = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations
      .find(item => item.materialId === 'hospital-material-stent')!
    let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成历史开始',
    })).json()).data
    state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId: state.inProgress[0]!.id, note: '合成原记录两枚',
      material: { materialId: reserved.materialId, catalogVersion: 1, quantity: 2, reservationId: reserved.id, expectedReservationVersion: reserved.version },
    })).json()).data
    s.runtime.database.driver.exec("UPDATE inpatient_material_reservation SET material_snapshot_json=NULL; UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.chargeDefinition.unit','盒') WHERE item_id IN ('hospital-material-stent','hospital-material-balloon')")
    const historical = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations
    expect(historical.find(item => item.id === reserved.id)).toMatchObject({ unit: '个', priceFen: 80000 })
    expect(historical.find(item => item.materialId === 'hospital-material-balloon')).toMatchObject({ unit: null, specification: null })
    const preview = await previewCompletion(s, { requestId: row.id, expectedRequestVersion: state.requests[0]!.version, executionId: state.inProgress[0]!.id,
      note: '合成按原单位核实减少', finalMaterials: [{ materialId: reserved.materialId, catalogVersion: 1, quantity: 1,
        materialUseIds: state.inProgress[0]!.materials.map(item => item.id), reservationId: reserved.id,
        expectedReservationVersion: historical.find(item => item.id === reserved.id)!.version }], releaseReservations: [] })
    expect(preview.materials[0]!.item.chargeDefinition.unit).toBe('个')
    expect(preview.materialDeltaFen).toBe(-80000)
  })
  it('旧已完成且全耗尽的预留升级后继续关闭，历史用量、费用与回执不改写', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    const reserved = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await (await s.request(s.doctor, `${s.path}/material-reservations`, {
      encounterVersion: prepared.encounterVersion, requestId: row.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reason: '合成旧版全量预留',
    })).json()).data.reservations[0]!
    const key = randomUUID(), input = { requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      note: '合成旧版全量实施', materials: [{ materialId: reserved.materialId, catalogVersion: 1, quantity: 2, reservationId: reserved.id }] }
    const receipt = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)).json())
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    // 公开入口形成旧版相同的持久事实；移除本次迁移标记以验证真实重启升级。
    s.runtime.database.driver.prepare('DELETE FROM schema_migration WHERE migration_id=?').run('0102_surgery-reservation-completion-policy.sql')
    await s.runtime.close()
    const reopened = await createClinMeshRuntime(s.options)
    cleanups.push(() => reopened.close())
    const invoke = (cookie: string, path: string, input?: unknown, idempotencyKey = randomUUID()) => reopened.app.request(path, {
      method: input === undefined ? 'GET' : 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      ...(input === undefined ? {} : { body: JSON.stringify({ input }) }),
    })
    const migrated = inpatientMaterialReservationListSchema.parse(await (await invoke(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]!
    expect(migrated).toMatchObject({ status: 'replaced', consumedQuantity: 2, remainingQuantity: 0, releaseReason: expect.stringContaining('历史手术已完成') })
    expect(inpatientSurgerySchema.parse(await (await invoke(s.doctor, `${s.path}/surgeries`)).json())).toEqual(receipt.data)
    expect(inpatientChargesSchema.parse(await (await invoke(s.cashier, `${s.path}/charges`)).json())).toEqual(fees)
    expect(inpatientSurgeryResponseSchema.parse(await (await invoke(s.doctor, `${s.path}/surgeries/execute`, input, key)).json())).toEqual(receipt)
    const corrected = await invoke(s.doctor, `${s.path}/surgeries/correct-material`, { requestId: row.id, expectedRequestVersion: receipt.data.requests[0]!.version,
      executionId: receipt.data.executions[0]!.id, materialUseId: receipt.data.executions[0]!.materials[0]!.id, note: '合成升级后减少为一枚',
      replacement: { materialId: reserved.materialId, catalogVersion: 1, quantity: 1, reservationId: reserved.id, expectedReservationVersion: migrated.version } })
    expect(corrected.status).toBe(200)
    expect(inpatientMaterialReservationListSchema.parse(await (await invoke(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0])
      .toMatchObject({ status: 'released', consumedQuantity: 1, remainingQuantity: 0 })
  })
  it('按当前可见版本更正同一部分预留，旧版本失败不改变用量和费用', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const reserved = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
      requestId: request.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reason: '合成部分使用更正对照' })
    expect(reserved.status).toBe(200)
    const reservation = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await reserved.json()).data.reservations[0]!
    const started = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始' })).json()).data
    const recorded = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: request.id, expectedRequestVersion: started.requests[0]!.version, executionId: started.inProgress[0]!.id, note: '合成第一枚',
      material: { materialId: reservation.materialId, catalogVersion: reservation.catalogVersion, quantity: 1,
        reservationId: reservation.id, expectedReservationVersion: reservation.version },
    })).json()).data
    const visible = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]!
    const input = { requestId: request.id, expectedRequestVersion: recorded.requests[0]!.version,
      executionId: recorded.inProgress[0]!.id, materialUseId: recorded.inProgress[0]!.materials[0]!.id, note: '核实并更正原使用说明',
      replacement: { materialId: visible.materialId, catalogVersion: visible.catalogVersion, quantity: 1,
        reservationId: visible.id, expectedReservationVersion: visible.version },
    }
    const stale = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      ...input, replacement: { ...input.replacement, expectedReservationVersion: reservation.version },
    })
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('INPATIENT_RESERVATION_CONFLICT')
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]).toEqual(visible)
    const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, input)
    expect(corrected.status).toBe(200)
    const result = inpatientSurgeryResponseSchema.parse(await corrected.json()).data.inProgress[0]!
    expect(result.materials).toHaveLength(1)
    expect(result.materials[0]!.id).not.toBe(input.materialUseId)
    expect(result.materialHistory).toHaveLength(2)
    expect(result.materialHistory.map((item: { recordingKind: string }) => item.recordingKind)).toEqual(['initial', 'initial'])
    const after = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]!
    expect(after).toMatchObject({ status: 'reserved', quantity: 2, consumedQuantity: 1, remainingQuantity: 1 })
    expect(after.version).toBeGreaterThan(visible.version)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(80000)
  })
  it('术中单笔实际使用只记本笔费用，保留部分预留且不提前完成手术', async () => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    const reservation = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
      requestId: request.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reason: '合成术前两枚预留' })
    expect(reservation.status).toBe(200)
    const reserved = (await reservation.json()).data.reservations[0]
    const started = await s.request(s.doctor, `${s.path}/surgeries/start`, { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成开始逐笔登记' })
    expect(started.status).toBe(200)
    const running = await started.json(), progress = running.data.inProgress[0]
    expect(running.data.executions).toEqual([])
    const recorded = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { requestId: request.id,
      expectedRequestVersion: running.data.requests[0].version, executionId: progress.id, note: '合成确认第一枚实际使用',
      material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1,
        reservationId: reserved.id, expectedReservationVersion: reserved.version } })
    expect(recorded.status).toBe(200)
    const result = await recorded.json()
    expect(result.data.requests[0].status).toBe('ready')
    expect(result.data.executions).toEqual([])
    expect(result.data.inProgress[0].materials).toEqual([expect.objectContaining({ quantity: 1, amountFen: 80000 })])
    const remaining = (await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]
    expect(remaining).toMatchObject({ status: 'reserved', quantity: 2, consumedQuantity: 1, remainingQuantity: 1, version: 2 })
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(charges.chargesFen).toBe(80000)
    expect(charges.charges.map(charge => charge.kind)).toEqual(['material'])
    const procedure = await (await s.request(s.doctor, `/fhir/R5/Procedure/${progress.id}`)).json()
    expect(procedure.status).toBe('in-progress')
  })

  it('耗材记录更正追加原费用冲正并保留原记录，仅当前使用参与临床事实', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), request = prepared.requests[0]
    const started = await s.request(s.doctor, `${s.path}/surgeries/start`, { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成更正病例开始' })
    expect(started.status).toBe(200)
    const running = (await started.json()).data, executionId = running.inProgress[0].id
    const used = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { requestId: request.id,
      expectedRequestVersion: running.requests[0].version, executionId, note: '合成误录支架',
      material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1 } })
    expect(used.status).toBe(200)
    const previous = (await used.json()).data, originalUseId = previous.inProgress[0].materials[0].id
    const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, { requestId: request.id,
      expectedRequestVersion: previous.requests[0].version, executionId, materialUseId: originalUseId, note: '原记录错误，实际为球囊',
      replacement: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 } })
    expect(corrected.status).toBe(200)
    const result = (await corrected.json()).data.inProgress[0]
    expect(result.materials).toEqual([expect.objectContaining({ item: expect.objectContaining({ id: 'hospital-material-balloon' }), quantity: 1, amountFen: 40000 })])
    expect(result.materialHistory).toHaveLength(2)
    expect(result.materialHistory.find((item: { id: string }) => item.id === originalUseId)).toMatchObject({
      quantity: 1, amountFen: 80000, correction: { note: '原记录错误，实际为球囊', replacementMaterialUseId: result.materials[0].id } })
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(charges.charges.map(charge => charge.amountFen)).toEqual([80000, -80000, 40000])
    expect(charges.chargesFen).toBe(40000)
    expect(charges.charges[1]?.reversalOf).toBe(charges.charges[0]?.id)
  })

  it('旧完成输入只追加一次术式费并保留全部未选预留，同键重放保持兼容', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), request = prepared.requests[0]
    for (const [materialId, requestId] of [['hospital-material-stent', request.id], ['hospital-material-balloon', undefined]] as const) {
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
        ...(requestId === undefined ? {} : { requestId }), materialId, catalogVersion: 1, quantity: 2, reason: '合成手术及后续治疗预留' })).status).toBe(200)
    }
    const reservations = (await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations
    const reserved = reservations.find((item: { materialId: string }) => item.materialId === 'hospital-material-stent')
    const started = await s.request(s.doctor, `${s.path}/surgeries/start`, { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成完成病例开始' })
    expect(started.status).toBe(200)
    const running = (await started.json()).data, executionId = running.inProgress[0].id
    const used = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { requestId: request.id,
      expectedRequestVersion: running.requests[0].version, executionId, note: '合成实际使用一枚',
      material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reservationId: reserved.id, expectedReservationVersion: reserved.version } })
    expect(used.status).toBe(200)
    const previous = (await used.json()).data, key = randomUUID(), input = { requestId: request.id,
      expectedRequestVersion: previous.requests[0].version, executionId, note: '合成手术结束，未用绑定预留收拢' }
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)
    expect(completed.status).toBe(200)
    const receipt = await completed.json()
    expect(receipt.data.inProgress).toEqual([])
    expect(receipt.data.executions[0]).toMatchObject({ id: executionId, materials: [expect.objectContaining({ quantity: 1, amountFen: 80000 })] })
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/complete`, input, key)).json()).toEqual(receipt)
    expect((await s.request(s.doctor, `${s.path}/surgeries/complete`, input)).status).toBe(409)
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(fees.chargesFen).toBe(280000)
    expect(fees.charges.filter(charge => charge.kind === 'surgery')).toHaveLength(1)
    expect(fees.charges.filter(charge => charge.kind === 'material')).toHaveLength(1)
    const after = (await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations
    expect(after.find((item: { id: string }) => item.id === reserved.id)).toMatchObject({ status: 'reserved', consumedQuantity: 1, remainingQuantity: 1 })
    expect(after.find((item: { materialId: string }) => item.materialId === 'hospital-material-balloon')).toMatchObject({ status: 'reserved', consumedQuantity: 0, remainingQuantity: 2 })
    expect((await (await s.request(s.doctor, `/fhir/R5/Procedure/${executionId}`)).json()).status).toBe('completed')
  })

  it.each([1, 2])('术后沿用原预留更正 %i 件使用，保留原关闭边界与费用历史', async quantity => {
    const s = await setup(), prepared = inpatientSurgerySchema.parse(await readySurgery(s, false)), request = prepared.requests[0]!
    for (const materialId of ['hospital-material-stent', 'hospital-material-balloon']) {
      expect((await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
        requestId: request.id, materialId, catalogVersion: 1, quantity: 2, reason: '合成术后同预留更正' })).status).toBe(200)
    }
    const reserved = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
      .reservations.find(item => item.materialId === 'hospital-material-stent')!
    const otherRequest = inpatientSurgerySchema.parse(await readySurgery(s, false)).requests.find(item => item.id !== request.id)!
    const otherReserved = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
      requestId: otherRequest.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reason: '合成其他手术专用预留' })
    expect(otherReserved.status).toBe(200)
    const started = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成手术开始' })).json()).data
    const recorded = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: request.id, expectedRequestVersion: started.requests[0]!.version, executionId: started.inProgress[0]!.id,
      material: { materialId: reserved.materialId, catalogVersion: reserved.catalogVersion, quantity,
        reservationId: reserved.id, expectedReservationVersion: reserved.version }, note: '合成原实际使用' })).json()).data
    const common = { requestId: request.id, expectedRequestVersion: recorded.requests[0]!.version, executionId: recorded.inProgress[0]!.id, note: '合成明确关闭原预留' }
    const currentReservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const visibleReservation = currentReservations.reservations.find(item => item.id === reserved.id)!
    const draft = { finalMaterials: [{ materialId: reserved.materialId, catalogVersion: 1, quantity, materialUseIds: recorded.inProgress[0]!.materials.map(item => item.id),
      reservationId: reserved.id, expectedReservationVersion: visibleReservation.version }],
      releaseReservations: currentReservations.reservations.filter(item => item.requestId === request.id).map(item => ({ reservationId: item.id, expectedReservationVersion: item.version })) }
    const preview = await previewCompletion(s, { ...common, ...draft })
    const completed = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      ...common, reconciliation: { ...draft, expectedFingerprint: preview.fingerprint } })).json()).data
    const beforeReservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    const visible = beforeReservations.reservations.find(item => item.id === reserved.id)!
    const unrelated = beforeReservations.reservations.find(item => item.materialId === 'hospital-material-balloon')!
    const otherReservation = beforeReservations.reservations.find(item => item.requestId === otherRequest.id)!
    expect(unrelated.status).toBe('released')
    const execution = completed.executions[0]!, original = execution.materials[0]!, key = randomUUID()
    const input = { requestId: request.id, expectedRequestVersion: completed.requests[0]!.version, executionId: execution.id,
      materialUseId: original.id, note: '合成核实原使用说明', replacement: { materialId: visible.materialId,
        catalogVersion: visible.catalogVersion, quantity, reservationId: visible.id, expectedReservationVersion: visible.version } }
    const beforeFees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    for (const replacement of [
      { ...input.replacement, expectedReservationVersion: reserved.version },
      { ...input.replacement, quantity: 3 },
      { ...input.replacement, reservationId: otherReservation.id, expectedReservationVersion: otherReservation.version },
      { materialId: unrelated.materialId, catalogVersion: unrelated.catalogVersion, quantity: 1,
        reservationId: unrelated.id, expectedReservationVersion: unrelated.version },
    ]) {
      const rejected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, { ...input, replacement })
      expect(rejected.status).toBe(409)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INPATIENT_RESERVATION_CONFLICT')
    }
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())).toEqual(beforeFees)
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(completed)
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())).toEqual(beforeReservations)
    const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, input, key)
    expect(corrected.status).toBe(200)
    const receipt = inpatientSurgeryResponseSchema.parse(await corrected.json()), result = receipt.data.executions[0]!
    expect(inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/correct-material`, input, key)).json())).toEqual(receipt)
    expect(result.materials).toHaveLength(1)
    expect(result.materials[0]).toMatchObject({ quantity, amountFen: quantity * 80000 })
    expect(result.materials[0]!.id).not.toBe(original.id)
    expect(result.materialHistory).toHaveLength(2)
    expect(result.materialHistory.find(item => item.id === result.materials[0]!.id)?.reservationId).toBe(reserved.id)
    expect(result.materialHistory.find(item => item.id === original.id)?.correction?.replacementMaterialUseId).toBe(result.materials[0]!.id)
    const after = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
    expect(after.reservations.find(item => item.id === reserved.id)).toMatchObject({ status: quantity === 2 ? 'replaced' : 'released',
      consumedQuantity: quantity, remainingQuantity: 0, version: visible.version + 2 })
    expect(after.reservations.find(item => item.id === unrelated.id)).toEqual(unrelated)
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(fees.chargesFen).toBe(200000 + quantity * 80000)
    expect(fees.charges.filter(item => item.kind === 'surgery')).toHaveLength(1)
    expect(fees.charges.filter(item => item.kind !== 'surgery').map(item => item.amountFen)).toEqual([quantity * 80000, -quantity * 80000, quantity * 80000])
    const removed = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      requestId: request.id, expectedRequestVersion: receipt.data.requests[0]!.version, executionId: execution.id,
      materialUseId: result.materials[0]!.id, note: '合成核实该使用应取消' })).json()).data
    expect(removed.executions[0]!.materials).toEqual([])
    expect(inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
      .reservations.find(item => item.id === reserved.id)).toMatchObject({ status: 'released', consumedQuantity: 0, remainingQuantity: 0 })
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(200000)
  })

  it('术后纠错复用已经存在的现金冲正，原使用不能再次更正', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), request = prepared.requests[0]
    const started = await s.request(s.doctor, `${s.path}/surgeries/start`, { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成术后更正开始' })
    const running = (await started.json()).data, executionId = running.inProgress[0].id
    const use = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { requestId: request.id, expectedRequestVersion: running.requests[0].version,
      executionId, note: '合成原材料记录', material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1 } })
    const used = (await use.json()).data
    const ended = await s.request(s.doctor, `${s.path}/surgeries/complete`, { requestId: request.id, expectedRequestVersion: used.requests[0].version,
      executionId, note: '合成结束后发现录入错误' })
    expect(ended.status).toBe(200)
    const completed = (await ended.json()).data, original = completed.executions[0].materialHistory[0]
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    const charge = charges.charges.find(item => item.sourceId === original.id)!
    expect((await s.request(s.cashier, `${s.path}/charges/reverse`, { chargeId: charge.id, expectedChargeVersion: charge.version, reason: '合成收费员先完成精确冲正' })).status).toBe(200)
    const input = { requestId: request.id, expectedRequestVersion: completed.requests[0].version, executionId, materialUseId: original.id,
      note: '术后核实原记录应为球囊', replacement: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 } }
    const corrected = await s.request(s.doctor, `${s.path}/surgeries/correct-material`, input)
    expect(corrected.status).toBe(200)
    const current = (await corrected.json()).data
    expect(current.executions[0].materials[0].item.id).toBe('hospital-material-balloon')
    const fees = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json())
    expect(fees.charges.filter(item => item.reversalOf === charge.id)).toHaveLength(1)
    expect(fees.chargesFen).toBe(240000)
    expect((await s.request(s.doctor, `${s.path}/surgeries/correct-material`, { ...input, expectedRequestVersion: current.requests[0].version })).status).toBe(409)
  })

  it('逐笔登记拒绝越岗、旧版本、缺单位和超预留，原意图重放不重复计费', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), request = prepared.requests[0]
    const started = await s.request(s.doctor, `${s.path}/surgeries/start`, { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成边界检查开始' })
    expect(started.status).toBe(200)
    const running = (await started.json()).data, executionId = running.inProgress[0].id
    const common = { requestId: request.id, expectedRequestVersion: running.requests[0].version, executionId, note: '合成使用边界' }
    const material = { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1 }
    expect((await s.request(s.nurse, `${s.path}/surgeries/record-material`, { ...common, material })).status).toBe(403)
    expect((await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, expectedRequestVersion: request.version, material })).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, material: { ...material, materialId: 'hospital-material-cv-60' } })).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, { requestId: request.id, expectedRequestVersion: common.expectedRequestVersion,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '拒绝已开始手术被一口气重做', materials: [] })).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/surgeries/cancel`, { requestId: request.id, expectedRequestVersion: common.expectedRequestVersion, note: '不能取消实际已开始手术' })).status).toBe(409)
    const reserved = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: running.encounterVersion, requestId: request.id,
      materialId: material.materialId, catalogVersion: 1, quantity: 1, reason: '合成有界预留' })
    const reservation = (await reserved.json()).data.reservations[0]
    const selected = { ...material, reservationId: reservation.id, expectedReservationVersion: reservation.version }
    expect((await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, material: { ...selected, quantity: 2 } })).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, material: { ...selected, expectedReservationVersion: 99 } })).status).toBe(409)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(0)
    const key = randomUUID(), first = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, material: selected }, key)
    expect(first.status).toBe(200)
    const receipt = await first.json()
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, { ...common, material: selected }, key)).json()).toEqual(receipt)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(80000)
    const currentReservation = (await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]
    expect(currentReservation).toMatchObject({ status: 'replaced', consumedQuantity: 1, remainingQuantity: 0, version: 2 })
    for (const action of ['start', 'record-material', 'correct-material', 'complete']) {
      expect((await s.runtime.app.request(`${s.path}/surgeries/${action}`, { method: 'POST', headers: {
        cookie: s.doctor, origin: 'https://untrusted.example', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: common }) })).status).toBe(403)
    }
  })

  it('手术目录保留231条心血管来源、表价及未知单位，不伪造可收费定义', async () => {
    const s = await setup()
    const response = await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')
    expect(response.status).toBe(200)
    const catalog = inpatientSurgeryCatalogSchema.parse(await response.json())
    expect(catalog.procedures).toHaveLength(8)
    expect(catalog.materials).toHaveLength(236)
    for (const [id, unit, priceFen] of [
      ['hospital-material-stent', '个', 80000],
      ['hospital-material-balloon', '个', 40000],
      ['hospital-material-guidewire', '根', 20000],
    ] as const) {
      const item = catalog.materials.find(item => item.id === id)
      expect(item).toMatchObject({ chargeDefinition: { unit, priceFen, synthetic: true } })
      expect(item).not.toHaveProperty('reference')
    }
    const imported = catalog.materials.filter((item: { reference?: unknown }) => item.reference !== undefined)
    expect(imported).toHaveLength(231)
    expect(imported.filter(item => 'chargeDefinition' in item)).toHaveLength(52)
    expect(imported.filter(item => 'unavailableReason' in item && item.unavailableReason === 'unit-unconfirmed')).toHaveLength(179)
    expect(imported.find((item: { id: string }) => item.id === 'hospital-material-cv-8')).toMatchObject({
      chargeDefinition: { priceFen: 1199000, unit: '台', synthetic: true },
      reference: { category: '常规起搏类', specification: null, unit: '台', priceFen: 1199000,
        effectiveFrom: '2026-08-01', effectiveThrough: null, sourceId: 'HN-PACING-2026',
        workbookSha256: '76147edf46552c906750bb2a8697596cd47acf3450c322168f92a5b8e2348cc3', row: 8,
        original: { '中选价格（元）': '11990', '原表计价单位': '台' },
        source: { '原件 SHA-256': '20ff7320ba7c7f657a1bfa644e081e7f16c65be1885953da8c566c25dc53eee8' } },
    })
    const unknownUnit = imported.find((item: { id: string }) => item.id === 'hospital-material-cv-60')
    expect(unknownUnit).toMatchObject({ unavailableReason: 'unit-unconfirmed', reference: {
      unit: null, specification: null, priceFen: 20000, effectiveFrom: '2023-04-15', sourceId: 'TJ2023-1',
      applicability: '历史参考；原通知规定到期未接续品种继续执行，具体品种后续接续和现行状态未核实',
    } })
    expect(unknownUnit).not.toHaveProperty('chargeDefinition')
    expect(imported.find((item: { id: string }) => item.id === 'hospital-material-cv-238')).toMatchObject({
      reference: { priceFen: 84600, effectiveThrough: '2025-12-31', sourceId: 'ZJ-STENT-2' },
    })
    expect(imported.find((item: { id: string }) => item.id === 'hospital-material-cv-19')).toMatchObject({
      chargeDefinition: { priceFen: 3200000 }, reference: { priceFen: 3200000, baseSupplyPriceFen: 2880000 },
    })
    expect(imported.find((item: { id: string }) => item.id === 'hospital-material-cv-108')).toMatchObject({ reference: { priceFen: 31740 } })
    expect(imported.find((item: { id: string }) => item.id === 'hospital-material-cv-120')).toMatchObject({ reference: { priceFen: 54720 } })
  })

  it('缺计价单位耗材拒绝实际使用且不产生Procedure或费用，明确单位按表价计费', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), row = prepared.requests[0]
    const input = { requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      note: '按已确认表价记录合成耗材使用', materials: [{ materialId: 'hospital-material-cv-60', catalogVersion: 1, quantity: 2 }] }
    const rejected = await s.request(s.doctor, `${s.path}/surgeries/execute`, input)
    expect(rejected.status).toBe(409)
    expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('CATALOG_CONFLICT')
    expect(inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(prepared)
    expect(fhirBundleSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()).total).toBe(0)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toEqual([])
    const executed = await s.request(s.doctor, `${s.path}/surgeries/execute`, { ...input,
      materials: [{ materialId: 'hospital-material-cv-8', catalogVersion: 1, quantity: 2 }] })
    expect(executed.status).toBe(200)
    expect(inpatientSurgeryResponseSchema.parse(await executed.json()).data.executions[0]!.materials[0]).toMatchObject({ quantity: 2, amountFen: 2398000,
      item: { id: 'hospital-material-cv-8', chargeDefinition: { priceFen: 1199000, unit: '台' }, reference: { sourceId: 'HN-PACING-2026' } } })
    const charges = inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges
    expect(charges.map(item => item.amountFen)).toEqual([200000, 2398000])
  })

  it.each(['request','check-preop','confirm-consent','cancel','execute'])('手术%s拒绝缺失或恶意Origin且不写入，可信Origin正常', async action => {
    const s = await setup(), cookie = action === 'check-preop' ? s.nurse : s.doctor
    let input: Record<string,unknown> = { encounterVersion:s.admission.versionId,procedureId:'hospital-surgery-4',catalogVersion:1,
      surgeryType:'elective',locationId:'location-operating-center',surgeonPractitionerId:'practitioner-inpatient-doctor',anesthesiaMethod:'general',preopOrderPolicy:'continue-active',
      plannedFor:'2026-08-25T01:00:00.000Z',reason:'合成Origin门禁验证' }
    if (action === 'execute') {
      const state = await readySurgery(s, false), row = state.requests[0]
      input = { requestId:row.id,expectedRequestVersion:row.version,procedureId:'hospital-surgery-4',catalogVersion:1,materials:[],note:'合成实际实施' }
    } else if (action !== 'request') {
      const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, input)
      expect(requested.status).toBe(200)
      const row = (await requested.json()).data.requests[0]
      input = action === 'confirm-consent'
        ? { requestId:row.id,expectedRequestVersion:row.version,expectedDiagnosisRevision:0,signerRole:'patient',signerName:s.patient.name,patientChoice:'agree',note:'合成准备或取消' }
        : { requestId:row.id,expectedRequestVersion:row.version,note:'合成准备或取消' }
    }
    const before = await (await s.request(s.doctor, `${s.path}/surgeries`)).json()
    for (const origin of [undefined,'https://untrusted.example']) {
      const rejected = await s.runtime.app.request(`${s.path}/surgeries/${action}`, { method:'POST',headers:{cookie,
        'content-type':'application/json','idempotency-key':randomUUID(),...(origin === undefined ? {} : {origin})},body:JSON.stringify({input}) })
      expect(rejected.status).toBe(403)
      expect((await rejected.json()).error.code).toBe('CSRF_REJECTED')
    }
    expect(await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).toEqual(before)
    expect((await s.request(cookie, `${s.path}/surgeries/${action}`, input)).status).toBe(200)
  })

  it('纯Agent Bearer的手术写入沿用现有无Origin例外', async () => {
    const s = await setup(), admin = await s.login('admin')
    const control = (path:string,input:unknown) => s.runtime.app.request(path,{method:'POST',headers:{cookie:admin,origin:'http://localhost',
      'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(input)})
    const clientResponse = await control('/api/agent/v1/clients',{name:'合成手术Agent'})
    expect(clientResponse.status).toBe(200)
    const client = await clientResponse.json()
    const grantResponse = await control('/api/agent/v1/grants',{agentClientId:client.agentClientId,operationIds:['inpatient.surgery.request'],
      practitionerRoleId:'practitioner-role-inpatient-doctor',purpose:'evaluation',ttlSeconds:3600})
    expect(grantResponse.status).toBe(200)
    const grant = await grantResponse.json()
    const requested = await s.runtime.app.request(`${s.path}/surgeries/request`, { method:'POST',headers:{authorization:`Bearer ${grant.token}`,
      'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({input:{encounterVersion:s.admission.versionId,
        procedureId:'hospital-surgery-4',catalogVersion:1,surgeryType:'elective',locationId:'location-operating-center',
        surgeonPractitionerId:'practitioner-inpatient-doctor',anesthesiaMethod:'general',preopOrderPolicy:'continue-active',plannedFor:'2026-08-25T01:00:00.000Z',reason:'合成Bearer手术申请'}}) })
    expect(requested.status).toBe(200)
    expect((await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).requests).toHaveLength(1)
  })

  it('混合时区的申请及实际执行按时间点排序，保留毫秒与稳定顺序', async () => {
    const s = await setup(), admin = await s.login('admin')
    const first = await readySurgery(s)
    const firstRequest = first.requests[0], firstExecution = first.executions[0]
    expect(first.virtualTime).toBe('2026-08-24T09:00:00+08:00')
    const requestIds = [firstRequest.id], executionIds = [firstExecution.id]
    let current = first.virtualTime
    for (const target of ['2026-08-24T01:00:00.001Z','2026-08-24T01:00:00.002Z']) {
      const advanced = await s.request(admin, '/api/sim/v1/scenario-runs/scenario-run-1/actions/advance-time', { expectedVirtualTime: current, targetVirtualTime: target })
      expect(advanced.status).toBe(200)
      const next = await readySurgery(s)
      requestIds.push(next.requests.find((row: { id: string }) => !requestIds.includes(row.id)).id)
      executionIds.push(next.executions.find((row: { id: string }) => !executionIds.includes(row.id)).id)
      current = target
    }
    const actual = await (await s.request(s.doctor, `${s.path}/surgeries`)).json()
    expect.soft(actual.requests.map((row: { id: string }) => row.id)).toEqual(requestIds)
    expect.soft(actual.executions.map((row: { id: string }) => row.id)).toEqual(executionIds)
    expect.soft(actual.requests.map((row: { requestedAt: string }) => row.requestedAt)).toEqual([
      '2026-08-24T09:00:00+08:00','2026-08-24T01:00:00.001Z','2026-08-24T01:00:00.002Z',
    ])
    expect(actual.executions.map((row: { performedAt: string }) => row.performedAt)).toEqual([
      '2026-08-24T09:00:00+08:00','2026-08-24T01:00:00.001Z','2026-08-24T01:00:00.002Z',
    ])
  })

  it('两个准备回执与公开审计关联真实申请版本，旧key重放不增加事件', async () => {
    const s = await setup()
    const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: s.admission.versionId,
      procedureId:'hospital-surgery-4',catalogVersion:1,surgeryType:'elective',locationId:'location-operating-center',
      surgeonPractitionerId:'practitioner-inpatient-doctor',anesthesiaMethod:'general',preopOrderPolicy:'continue-active',plannedFor:'2026-08-25T01:00:00.000Z',reason:'合成准备审计验证' })
    expect(requested.status).toBe(200)
    const id = (await requested.json()).data.requests[0].id
    const admin = await s.login('admin')
    const auditCount = async (cookie: string) => (await (await s.request(cookie, '/fhir/R5/AuditEvent?_total=accurate&_count=100')).json()).total
    const initialCount = await auditCount(admin)
    const initialDoctorCount = await auditCount(s.doctor)
    const replays: Array<{ cookie:string; action:string; input:Record<string,unknown>; key:string; response:unknown }> = []
    for (const [cookie,action,version] of [[s.nurse,'check-preop',2],[s.doctor,'confirm-consent',3]] as const) {
      const input: Record<string,unknown> = action === 'confirm-consent'
        ? { requestId:id,expectedRequestVersion:version-1,expectedDiagnosisRevision:0,signerRole:'patient',signerName:s.patient.name,patientChoice:'agree',note:'合成准备责任确认' }
        : { requestId:id,expectedRequestVersion:version-1,note:'合成准备责任确认' }
      const key = randomUUID()
      const prepared = await s.request(cookie, `${s.path}/surgeries/${action}`, input, key)
      expect(prepared.status).toBe(200)
      const response = await prepared.json(), reference = `InpatientSurgeryRequest/${id}`
      const effects = [{ kind:'updated',reference,versionId:String(version) }]
      expect.soft(response.effects).toEqual(effects)
      expect(response.data.requests[0].version).toBe(version)
      const receipt = await (await s.request(cookie, `/api/his/v1/command-receipts?operationId=inpatient.surgery.${action}&idempotencyKey=${key}`)).json()
      expect.soft(receipt.response.effects).toEqual(effects)
      const audit = await (await s.request(cookie, `/fhir/R5/AuditEvent/${response.auditId}`)).json()
      expect.soft(audit.entity).toEqual([{ role:{text:'updated'},what:{identifier:{
        system:'https://caizongyuan.github.io/clinmesh/identifier/command-effect-reference',value:reference,
      }} }])
      replays.push({cookie,action,input,key,response})
    }
    const requestResource = await (await s.request(s.doctor, `/fhir/R5/ServiceRequest/${id}`)).json()
    expect(requestResource.meta.versionId).toBe('1')
    expect(await auditCount(admin)).toBe(initialCount + 2)
    expect(await auditCount(s.doctor)).toBe(initialDoctorCount + 1)
    for (const replay of replays) expect(await (await s.request(replay.cookie, `${s.path}/surgeries/${replay.action}`, replay.input, replay.key)).json()).toEqual(replay.response)
    expect(await auditCount(admin)).toBe(initialCount + 2)
    expect(await auditCount(s.doctor)).toBe(initialDoctorCount + 1)
  })

  it('双准备门禁，计划与实际独立，执行和费用原子且原键重放', async () => {
    const s = await setup()
    const catalogResponse = await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')
    expect(catalogResponse.status).toBe(200)
    const catalog = await catalogResponse.json()
    expect(catalog.procedures.map((item: { coding: { code: string } }) => item.coding.code)).toContain('00.6600x008')
    const planned = catalog.procedures.find((item: { coding: { code: string } }) => item.coding.code === '47.0100')
    const actual = catalog.procedures.find((item: { coding: { code: string } }) => item.coding.code === '51.2300')
    const material = catalog.materials.find((item: { id: string }) => item.id === 'hospital-material-suture')
    const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: s.admission.versionId,
      procedureId: planned.id, catalogVersion: planned.version, surgeryType: 'elective', locationId: 'location-operating-center',
      surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'general', preopOrderPolicy: 'continue-active', plannedFor: '2026-08-25T01:00:00.000Z', reason: '合成示教手术申请' })
    expect(requested.status).toBe(200)
    let state = (await requested.json()).data
    const id = state.requests[0].id
    const execute = () => ({ requestId: id, expectedRequestVersion: state.requests[0].version, procedureId: actual.id,
      catalogVersion: actual.version, note: '实际实施术式与计划不同', materials: [{ materialId: material.id, catalogVersion: material.version, quantity: 2 }] })
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, execute())).status).toBe(409)
    expect(state.executions).toEqual([])
    const checked = await s.request(s.nurse, `${s.path}/surgeries/check-preop`, { requestId: id, expectedRequestVersion: state.requests[0].version, note: '已核对术前检查' })
    expect(checked.status).toBe(200)
    state = (await checked.json()).data
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, execute())).status).toBe(409)
    const consent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, { requestId: id, expectedRequestVersion: state.requests[0].version, expectedDiagnosisRevision: 0,
      signerRole: 'patient', signerName: s.patient.name, patientChoice: 'agree', note: '确认已签署知情同意书' })
    expect(consent.status).toBe(200)
    state = (await consent.json()).data
    expect(state.requests[0].status).toBe('ready')
    const key = randomUUID(), input = execute()
    const completed = await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)
    expect(completed.status).toBe(200)
    const body = await completed.json()
    expect(await (await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)).json()).toEqual(body)
    state = body.data
    expect(state.executions).toHaveLength(1)
    expect(state.requests[0].plannedProcedure.coding.code).toBe('47.0100')
    expect(state.executions[0]).toMatchObject({ requestId: id, actualProcedure: { coding: { code: '51.2300' } }, materials: [{ quantity: 2 }] })
    const procedures = await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()
    expect(procedures.total).toBe(1)
    const metadata = await (await s.request(s.doctor, '/fhir/R5/metadata')).json()
    const capability = metadata.rest[0].resource.find((item: { type: string }) => item.type === 'Procedure')
    expect(capability.interaction.map((item: { code: string }) => item.code)).toEqual(['read','vread','history-instance','search-type'])
    expect(capability.searchParam.map((item: { name: string }) => item.name)).toEqual(['patient','encounter'])
    expect((await s.request(s.doctor, '/fhir/R5/Procedure?status=completed')).status).toBe(400)
    expect((await (await s.request(s.doctor, `/fhir/R5/Procedure?patient=Patient/${s.patient.id}&_total=accurate`)).json()).total).toBe(1)
    expect(procedures.entry[0].resource).toMatchObject({ status: 'completed', code: { coding: [{ code: '51.2300' }] },
      subject: { reference: `Patient/${s.patient.id}` }, basedOn: [{ reference: `ServiceRequest/${id}` }] })
    const ledger = await (await s.request(s.cashier, `${s.path}/charges`)).json()
    expect(ledger.charges.map((charge: { kind: string; amountFen: number }) => ({ kind: charge.kind, amountFen: charge.amountFen }))).toEqual([
      { kind: 'surgery', amountFen: actual.chargeDefinition.priceFen },
      { kind: 'material', amountFen: material.chargeDefinition.priceFen * 2 },
      { kind: 'service', amountFen: 10000 },
    ])
    expect((await s.request(s.doctor, `${s.path}/surgeries/cancel`, { requestId: id, expectedRequestVersion: state.requests[0].version, note: '不能取消已实施事实' })).status).toBe(409)
  })

  it('岗位、当前病区、目录身份、旧版本和取消竞争均受门禁', async () => {
    const s = await setup()
    const request = { encounterVersion: s.admission.versionId, procedureId: 'hospital-surgery-1', catalogVersion: 1,
      surgeryType: 'elective', locationId: 'location-catheterization-lab', surgeonPractitionerId: 'practitioner-inpatient-doctor',
      anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active', plannedFor: '2026-08-25T01:00:00.000Z', reason: '合成申请' }
    expect((await s.request(s.nurse, `${s.path}/surgeries/request`, request)).status).toBe(403)
    expect((await s.request(s.cashier, `${s.path}/surgeries`)).status).toBe(403)
    for (const value of [{ ...request, procedureId: '00.6600' }, { ...request, catalogVersion: 999 }, { ...request, plannedFor: '2026-01-01T00:00:00Z' }]) {
      expect((await s.request(s.doctor, `${s.path}/surgeries/request`, value)).status).toBe(409)
    }
    const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, request)
    expect(requested.status).toBe(200)
    const row = (await requested.json()).data.requests[0]
    const preopAction = { requestId: row.id, expectedRequestVersion: row.version, note: '确认已核对' }
    const consentAction = { requestId: row.id, expectedRequestVersion: row.version, expectedDiagnosisRevision: 0, signerRole: 'patient', signerName: s.patient.name, patientChoice: 'agree', note: '确认已签署' }
    expect((await s.request(s.nurse, `${s.path}/surgeries/confirm-consent`, consentAction)).status).toBe(403)
    expect((await s.request(s.doctor, `${s.path}/surgeries/check-preop`, preopAction)).status).toBe(403)
    const consent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, consentAction)
    expect(consent.status).toBe(200)
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, { ...preopAction, expectedRequestVersion: 2, ...request, materials: [] })).status).toBe(400)
    const execution = { requestId: row.id, expectedRequestVersion: 2, procedureId: 'hospital-surgery-1', catalogVersion: 1, materials: [], note: '仅同意未核对不能执行' }
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, execution)).status).toBe(409)
    expect((await s.request(s.nurse, `${s.path}/surgeries/check-preop`, preopAction)).status).toBe(409)
    await addSecondaryInpatientWard(s.runtime)
    const switched = await s.runtime.app.request('/api/auth/role', { method: 'POST', headers: { cookie: s.nurse, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-ward-nurse-surgery' }) })
    expect(switched.status).toBe(200)
    expect((await s.request(s.nurse, `${s.path}/surgeries`)).status).toBe(403)
    const cancelInput = { requestId: row.id, expectedRequestVersion: 2, note: '取消合成未实施计划' }
    const race = await Promise.all([
      s.request(s.doctor, `${s.path}/surgeries/cancel`, cancelInput),
      s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, { ...consentAction, expectedRequestVersion: 2 }),
    ])
    expect(race.map(result => result.status).sort()).toEqual([200,409])
    const cancelled = await race.find(result => result.status === 200)!.json()
    expect(cancelled.effects).toEqual([
      {kind:'updated',reference:`InpatientSurgeryRequest/${row.id}`,versionId:'3'},
      {kind:'updated',reference:`ServiceRequest/${row.id}`,versionId:'2'},
    ])
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, { ...execution, expectedRequestVersion: 3 })).status).toBe(409)
    const final = await (await s.request(s.doctor, `${s.path}/surgeries`)).json()
    expect(final.executions).toEqual([])
    expect(final.requests[0]).toMatchObject({ status: 'cancelled', consentConfirmation: { note: expect.stringContaining('确认已签署') }, cancellation: { note: '取消合成未实施计划' } })
  })

  it.each(['projection','billing'])('%s 写入失败回滚实施、耗材和费用，原键可安全重试', async failure => {
    const s = await setup(), state = await readySurgery(s, false), row = state.requests[0]
    const input = { requestId: row.id, expectedRequestVersion: row.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      materials: [{ materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2 },
        { materialId: 'hospital-material-catheter', catalogVersion: 1, quantity: 3 }], note: '失败后不留部分事实' }
    const key = randomUUID()
    s.runtime.database.driver.exec(failure === 'projection'
      ? "CREATE TRIGGER fail_surgery BEFORE INSERT ON fhir_resource WHEN NEW.resource_type='Procedure' BEGIN SELECT RAISE(ABORT,'synthetic storage failure'); END;"
      : "CREATE TRIGGER fail_surgery BEFORE INSERT ON inpatient_charge WHEN NEW.kind='material' AND NEW.amount_fen=15000 BEGIN SELECT RAISE(ABORT,'synthetic storage failure'); END;")
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)).status).toBe(500)
    const failed = await (await s.request(s.doctor, `${s.path}/surgeries`)).json()
    expect(failed.executions).toEqual([])
    expect(failed.requests[0].status).toBe('ready')
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).charges).toEqual([])
    const procedures = await (await s.request(s.doctor, `/fhir/R5/Procedure?encounter=Encounter/${s.admission.id}&_total=accurate`)).json()
    expect(procedures.total).toBe(0)
    s.runtime.database.driver.exec('DROP TRIGGER fail_surgery')
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)).status).toBe(200)
    expect(inpatientChargesSchema.parse(await (await s.request(s.cashier, `${s.path}/charges`)).json()).chargesFen).toBe(219000)
  })

  it('已就绪申请的取消与实施竞争只提交一个结局', async () => {
    const s = await setup(), state = await readySurgery(s, false), row = state.requests[0]
    const common = { requestId: row.id, expectedRequestVersion: row.version, note: '合成取消与实施竞争' }
    const responses = await Promise.all([
      s.request(s.doctor, `${s.path}/surgeries/execute`, { ...common, procedureId: 'hospital-surgery-4', catalogVersion: 1, materials: [] }),
      s.request(s.doctor, `${s.path}/surgeries/cancel`, common),
    ])
    expect(responses.map(response => response.status).sort()).toEqual([200,409])
    const final = await (await s.request(s.doctor, `${s.path}/surgeries`)).json()
    const ledger = await (await s.request(s.cashier, `${s.path}/charges`)).json()
    if (final.requests[0].status === 'completed') {
      expect(final.executions).toHaveLength(1)
      expect(ledger.chargesFen).toBe(200000)
    } else {
      expect(final.requests[0].status).toBe('cancelled')
      expect(final.executions).toEqual([])
      expect(ledger.charges).toEqual([])
    }
  })

  it('已有Epoch重启只补缺失目录，不覆盖已冻结的院内配置', async () => {
    const s = await setup()
    s.runtime.database.driver.exec("DELETE FROM inpatient_surgery_catalog WHERE item_id='hospital-material-catheter'")
    s.runtime.database.driver.exec("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.chargeDefinition.priceFen',123456) WHERE item_id='hospital-surgery-4'")
    await s.runtime.close()
    const reopened = await createClinMeshRuntime(s.options)
    cleanups.push(() => reopened.close())
    const response = await reopened.app.request('/api/his/v1/inpatient/surgery-catalog', { headers: { cookie:s.doctor } })
    expect(response.status).toBe(200)
    const catalog = await response.json()
    expect(catalog.procedures).toHaveLength(8)
    expect(catalog.materials).toHaveLength(236)
    expect(catalog.procedures.find((item: { id: string }) => item.id === 'hospital-surgery-4').chargeDefinition.priceFen).toBe(123456)
  })

  it('心血管目录重启补缺不调旧价，旧耗材实施快照与原receipt仍可恢复，新Epoch重新安装全量', async () => {
    const s = await setup(), prepared = await readySurgery(s, false), key = randomUUID()
    const input = { requestId: prepared.requests[0].id, expectedRequestVersion: 3, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      note: '保留旧格式耗材实施', materials: [{ materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2 }] }
    const completed = await s.request(s.doctor, `${s.path}/surgeries/execute`, input, key)
    expect(completed.status).toBe(200)
    const original = inpatientSurgeryResponseSchema.parse(await completed.json()), admin = await s.login('admin')
    expect(original.data.executions[0]!.materials[0]!.item).not.toHaveProperty('reference')
    s.runtime.database.driver.prepare("DELETE FROM inpatient_surgery_catalog WHERE item_id='hospital-material-cv-238'").run()
    s.runtime.database.driver.prepare("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.chargeDefinition.priceFen',123) WHERE item_id='hospital-material-cv-8'").run()
    await s.runtime.close()
    const reopened = await createClinMeshRuntime(s.options)
    cleanups.push(() => reopened.close())
    const request = (cookie: string, path: string, body?: unknown, idempotencyKey = randomUUID()) => reopened.app.request(path, {
      method: body === undefined ? 'GET' : 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const catalog = inpatientSurgeryCatalogSchema.parse(await (await request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    expect(catalog.materials).toHaveLength(236)
    expect(new Set(catalog.materials.map((item: { id: string }) => item.id)).size).toBe(236)
    const retained = catalog.materials.find(item => item.id === 'hospital-material-cv-8')!
    expect('chargeDefinition' in retained && retained.chargeDefinition.priceFen).toBe(123)
    expect(inpatientSurgeryResponseSchema.parse(await (await request(s.doctor, `${s.path}/surgeries/execute`, { input }, key)).json())).toEqual(original)
    expect(inpatientSurgerySchema.parse(await (await request(s.doctor, `${s.path}/surgeries`)).json())).toEqual(original.data)
    expect((await request(admin, '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {})).status).toBe(200)
    const resetCatalog = inpatientSurgeryCatalogSchema.parse(await (await request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    expect(resetCatalog.materials).toHaveLength(236)
    const installed = resetCatalog.materials.find(item => item.id === 'hospital-material-cv-8')!
    expect('chargeDefinition' in installed && installed.chargeDefinition.priceFen).toBe(1199000)
  })

  it('术后医嘱只接受本次已实施事实并仍须护士校对', async () => {
    const s = await setup()
    const input = { encounterVersion: s.admission.versionId, duration: 'temporary', surgeryExecutionId: 'missing',
      selection: { kind: 'service', serviceId: 'hospital-service-diabetes-education', serviceVersion: 1, quantity: 1 } }
    const rejected = await s.request(s.doctor, `${s.path}/orders/issue`, input)
    expect(rejected.status).toBe(409)
    expect((await rejected.json()).error.code).toBe('INPATIENT_SURGERY_EXECUTION_REQUIRED')
    const state = await readySurgery(s)
    expect((await s.request(s.doctor, `${s.path}/orders/issue`, { ...input, surgeryExecutionId: state.requests[0].id })).status).toBe(409)
    const createdOther = await s.runtime.app.request('/api/his/v1/patients', { method:'POST', headers:{cookie:s.registrar,origin:'http://localhost','content-type':'application/json','idempotency-key':randomUUID()},
      body:JSON.stringify({expectedVersions:{},input:{name:'合成其他住院患者',gender:'male',birthDate:'1980-01-01',identifier:`SYN-${randomUUID()}`}}) })
    expect(createdOther.status).toBe(200)
    const otherPatient = (await createdOther.json()).data.patient
    const registeredOther = await s.request(s.registrar, '/api/his/v1/inpatient/admissions', { expectedEpoch:'epoch-1',patientId:otherPatient.id,
      patientVersion:otherPatient.versionId,admissionRoute:'direct',wardId:'ward-general',depositFen:0 })
    const other = (await registeredOther.json()).data.admission
    const receivedOther = await s.request(s.nurse, `/api/his/v1/inpatient/admissions/${other.id}/receive`, { encounterVersion:other.versionId,bedId:'bed-general-2' })
    expect(receivedOther.status).toBe(200)
    const foreign = await s.request(s.doctor, `/api/his/v1/inpatient/admissions/${other.id}/orders/issue`, { ...input,
      encounterVersion:(await receivedOther.json()).data.admission.versionId,surgeryExecutionId:state.executions[0].id })
    expect(foreign.status).toBe(409)
    expect((await foreign.json()).error.code).toBe('INPATIENT_SURGERY_EXECUTION_REQUIRED')
    const issued = await s.request(s.doctor, `${s.path}/orders/issue`, { ...input, surgeryExecutionId: state.executions[0].id })
    expect(issued.status).toBe(200)
    let clinical = (await issued.json()).data
    expect(clinical.orders[0]).toMatchObject({ surgeryExecutionId: state.executions[0].id, state: 'signed' })
    expect(clinical.executions).toEqual([])
    const requestResource = await (await s.request(s.doctor, `/fhir/R5/ServiceRequest/${clinical.orders[0].id}`)).json()
    expect(requestResource.supportingInfo).toEqual([{ reference: { reference: `Procedure/${state.executions[0].id}` } }])
    expect(requestResource).not.toHaveProperty('supportingInformation')
    const verified = await s.request(s.nurse, `${s.path}/orders/verify`, { orderId: clinical.orders[0].id, expectedOrderVersion: 1 })
    expect(verified.status).toBe(200)
    clinical = (await verified.json()).data
    expect(clinical.executions[0].status).toBe('pending')
    const diagnosis = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, { encounterVersion: s.admission.versionId, expectedRevision: 0,
      entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary', admissionCondition: '1' }] })
    expect(diagnosis.status).toBe(200)
    const medication = await s.request(s.doctor, `${s.path}/orders/issue`, { encounterVersion: (await diagnosis.json()).data.encounterVersion,
      duration: 'temporary', surgeryExecutionId: state.executions[0].id, selection: { kind: 'medication', catalogItemId: 'medication-amlodipine', catalogVersion: 1,
        doseText: '5 mg', doseQuantity: 1, frequencyCode: 'QD', routeCode: 'PO' } })
    expect(medication.status).toBe(200)
    const medicationOrder = (await medication.json()).data.orders.find((item: { kind: string }) => item.kind === 'medication')
    const medicationRequest = await (await s.request(s.doctor, `/fhir/R5/MedicationRequest/${medicationOrder.id}`)).json()
    expect(medicationRequest.supportingInformation).toEqual([{ reference: `Procedure/${state.executions[0].id}` }])
    const checkedMedication = await s.request(s.nurse, `${s.path}/orders/verify`, { orderId: medicationOrder.id, expectedOrderVersion: 1 })
    expect(checkedMedication.status).toBe(200)
    const execution = (await checkedMedication.json()).data.executions.find((item: { orderId: string }) => item.orderId === medicationOrder.id)
    expect((await s.request(s.nurse, `${s.path}/executions/administer`, { executionId: execution.id, expectedExecutionVersion: execution.version })).status).toBe(409)
  })

  it('常规无差异手术路径免填文字依据并保留留痕、指纹与回执，术式变更、通用预留与差额仍强制原因', async () => {
    const s = await setup()
    const prep = async (procedureId: string, reason: string) => {
      const current = inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())
      const created = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/request`, {
        encounterVersion: current.encounterVersion, procedureId, catalogVersion: 1,
        surgeryType: 'elective', locationId: 'location-operating-center',
        surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'general', preopOrderPolicy: 'continue-active',
        plannedFor: '2026-08-25T02:00:00.000Z', reason,
      })).json()).data.requests.find(item => item.reason === reason)!
      expect((await s.request(s.nurse, `${s.path}/surgeries/check-preop`, { requestId: created.id, expectedRequestVersion: created.version, note: '合成术前核对' })).status).toBe(200)
      expect((await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
        requestId: created.id, expectedRequestVersion: created.version + 1, expectedDiagnosisRevision: 0,
        signerRole: 'patient', signerName: s.patient.name, patientChoice: 'agree', note: '合成同意确认',
      })).status).toBe(200)
      return inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).requests.find(item => item.id === created.id)!
    }

    // 1. 整台记录（execute）：术式偏离、遗留本台预留、含无本台预留耗材均拒绝空说明；术式一致且整笔消耗本台全部预留免填通过
    const batchReq = await prep('hospital-surgery-4', '合成整台免填与拦截测试')
    expect((await s.request(s.doctor, `${s.path}/material-reservations`, {
      encounterVersion: s.admission.versionId, requestId: batchReq.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reason: '合成整台双支架预留',
    })).status).toBe(200)
    expect((await s.request(s.doctor, `${s.path}/material-reservations`, {
      encounterVersion: s.admission.versionId, materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1, reason: '合成住院通用球囊预留',
    })).status).toBe(200)
    const allReservations = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations
    const batchRes = allReservations.find(item => item.requestId === batchReq.id)!
    const generalRes = allReservations.find(item => item.requestId === undefined)!

    for (const badExecute of [
      { requestId: batchReq.id, expectedRequestVersion: batchReq.version, procedureId: 'hospital-surgery-1', catalogVersion: 1,
        materials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reservationId: batchRes.id }] },
      { requestId: batchReq.id, expectedRequestVersion: batchReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, materials: [] },
      { requestId: batchReq.id, expectedRequestVersion: batchReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
        materials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reservationId: batchRes.id },
          { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1, reservationId: generalRes.id }] },
      { requestId: batchReq.id, expectedRequestVersion: batchReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
        materials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reservationId: batchRes.id },
          { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1 }] },
    ]) {
      const rejected = await s.request(s.doctor, `${s.path}/surgeries/execute`, badExecute)
      expect(rejected.status).toBe(400)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')
    }

    const execKey = randomUUID()
    const execOk = await s.request(s.doctor, `${s.path}/surgeries/execute`, {
      requestId: batchReq.id, expectedRequestVersion: batchReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
      materials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 2, reservationId: batchRes.id }],
    }, execKey)
    expect(execOk.status, await execOk.clone().text()).toBe(200)
    const execReceipt = inpatientSurgeryResponseSchema.parse(await execOk.json())
    const execRecord = execReceipt.data.executions.find(item => item.requestId === batchReq.id)!
    expect(execRecord.note.length).toBeGreaterThan(0)
    expect(execRecord.materialHistory[0]!.note).toContain('合成整台双支架预留')
    expect(commandReceiptLookupSchema.parse(await (await s.request(s.doctor,
      `/api/his/v1/command-receipts?operationId=inpatient.surgery.execute&idempotencyKey=${execKey}`)).json()).response).toEqual(execReceipt)

    // 2. 逐笔路径（start / record-material / preview-completion / complete）
    const stepReq = await prep('hospital-surgery-1', '合成逐笔常规与偏差测试')
    expect((await s.request(s.doctor, `${s.path}/material-reservations`, {
      encounterVersion: (await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).encounterVersion,
      requestId: stepReq.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reason: '合成术前单支架预留',
    })).status).toBe(200)
    const stepRes = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json())
      .reservations.find(item => item.requestId === stepReq.id)!

    const badStart = await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: stepReq.id, expectedRequestVersion: stepReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '   ',
    })
    expect(badStart.status).toBe(400)
    expect(apiErrorSchema.parse(await badStart.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')

    const startOk = await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: stepReq.id, expectedRequestVersion: stepReq.version, procedureId: 'hospital-surgery-1', catalogVersion: 1,
    })
    expect(startOk.status, await startOk.clone().text()).toBe(200)
    let stepState = inpatientSurgeryResponseSchema.parse(await startOk.json()).data
    const running = stepState.inProgress.find(item => item.requestId === stepReq.id)!
    expect(running.note.length).toBeGreaterThan(0)

    // 未绑定预留或仅绑定住院通用预留时，省略说明须拒绝
    for (const badMaterial of [
      { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1 },
      { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1, reservationId: generalRes.id, expectedReservationVersion: generalRes.version },
    ]) {
      const rejected = await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
        requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
        executionId: running.id, material: badMaterial,
      })
      expect(rejected.status).toBe(400)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')
    }

    // 还有未消耗本台预留时，不填说明预览或旧版直接完成均须拒绝
    const prematurePreview = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, finalMaterials: [], releaseReservations: [],
    })
    expect(prematurePreview.status).toBe(400)
    expect(apiErrorSchema.parse(await prematurePreview.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')
    const prematureLegacyComplete = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version, executionId: running.id,
    })
    expect(prematureLegacyComplete.status).toBe(400)
    expect(apiErrorSchema.parse(await prematureLegacyComplete.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')

    // 绑定本台有效预留免填登记成功，且术中已显式说明的额外耗材在完术零差额时无需二次手填说明
    const recPlanned = await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reservationId: stepRes.id, expectedReservationVersion: stepRes.version },
    })
    expect(recPlanned.status, await recPlanned.clone().text()).toBe(200)
    stepState = inpatientSurgeryResponseSchema.parse(await recPlanned.json()).data
    expect(stepState.inProgress[0]!.materialHistory[0]!.note).toContain('合成术前单支架预留')

    const recExtra = await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, note: '分支保护加用缝线', material: { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1 },
    })
    expect(recExtra.status).toBe(200)
    stepState = inpatientSurgeryResponseSchema.parse(await recExtra.json()).data
    const uses = stepState.inProgress[0]!.materialHistory

    // 完术现场改量（deltaQuantity !== 0）而未填说明须拒绝
    const deltaWithoutNote = await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, finalMaterials: [
        { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, materialUseIds: [uses[0]!.id], reservationId: stepRes.id, expectedReservationVersion: stepRes.version + 1 },
        { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2, materialUseIds: [uses[1]!.id] },
      ], releaseReservations: [],
    })
    expect(deltaWithoutNote.status).toBe(400)
    expect(apiErrorSchema.parse(await deltaWithoutNote.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')

    // 完术零净差额且无未消耗本台预留：省略 note 预览与空白 note 完成指纹一致并成功
    const finalMaterials = [
      { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, materialUseIds: [uses[0]!.id], reservationId: stepRes.id, expectedReservationVersion: stepRes.version + 1 },
      { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1, materialUseIds: [uses[1]!.id] },
    ]
    const preview = await previewCompletion(s, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, finalMaterials, releaseReservations: [],
    })
    expect(preview.materialDeltaFen).toBe(0)
    const completeKey = randomUUID()
    const completed = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: stepReq.id, expectedRequestVersion: stepState.requests.find(r => r.id === stepReq.id)!.version,
      executionId: running.id, note: '   ', reconciliation: { finalMaterials, releaseReservations: [], expectedFingerprint: preview.fingerprint },
    }, completeKey)
    expect(completed.status, await completed.clone().text()).toBe(200)
    const completeReceipt = inpatientSurgeryResponseSchema.parse(await completed.json())
    const finished = completeReceipt.data.executions.find(item => item.id === running.id)!
    expect(finished.note).toBe('最终用量按术中已登记量核实，偏离原因已在术中登记')
    const procedureResource = fhirResourceSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure/${running.id}`)).json())
    expect(z.object({ status: z.literal('completed'), note: z.array(z.object({ text: z.string().min(1) })).min(2) }).loose().parse(procedureResource).status).toBe('completed')

    // 术后补登记与更正继续保持必填原因门禁
    const latestReqVersion = completeReceipt.data.requests.find(r => r.id === stepReq.id)!.version
    expect((await s.request(s.doctor, `${s.path}/surgeries/supplement-material`, {
      requestId: stepReq.id, expectedRequestVersion: latestReqVersion, executionId: running.id,
      material: { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 1 },
      expectedCharge: { id: 'hospital-charge-material-suture', priceFen: 2000, unit: '包' },
    })).status).toBe(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/correct-material`, {
      requestId: stepReq.id, expectedRequestVersion: latestReqVersion, executionId: running.id, materialUseId: uses[1]!.id,
    })).status).toBe(400)
  })

  it('纯零耗材完术、术式变更开始后完术留痕保留与已确认术前清单少用及多用分支校验', async () => {
    const s = await setup()
    const makeReady = async (reason: string, procedureId = 'hospital-surgery-4') => {
      const current = inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())
      const created = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/request`, {
        encounterVersion: current.encounterVersion, procedureId, catalogVersion: 1,
        surgeryType: 'elective', locationId: 'location-operating-center',
        surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'general', preopOrderPolicy: 'continue-active',
        plannedFor: '2026-08-25T02:00:00.000Z', reason,
      })).json()).data.requests.find(row => row.reason === reason)!
      expect((await s.request(s.nurse, `${s.path}/surgeries/check-preop`, { requestId: created.id, expectedRequestVersion: created.version, note: '术前核对完成' })).status).toBe(200)
      const checked = inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).requests.find(row => row.id === created.id)!
      const consented = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
        requestId: created.id, expectedRequestVersion: checked.version, expectedDiagnosisRevision: 0,
        signerRole: 'patient', signerName: s.patient.name, patientChoice: 'agree', note: '已签署手术同意书',
      })).json()).data
      return consented.requests.find(row => row.id === created.id)!
    }

    // 1. 纯零耗材手术：start / preview-completion / complete 全程省略 note
    const zeroReq = await makeReady('纯零耗材免填核实')
    const zeroStarted = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: zeroReq.id, expectedRequestVersion: zeroReq.version, procedureId: 'hospital-surgery-4', catalogVersion: 1,
    })).json()).data
    const zeroRunning = zeroStarted.inProgress.find(item => item.requestId === zeroReq.id)!
    const zeroPreview = await previewCompletion(s, {
      requestId: zeroReq.id, expectedRequestVersion: zeroStarted.requests.find(r => r.id === zeroReq.id)!.version,
      executionId: zeroRunning.id, finalMaterials: [], releaseReservations: [],
    })
    const zeroDoneResp = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: zeroReq.id, expectedRequestVersion: zeroStarted.requests.find(r => r.id === zeroReq.id)!.version,
      executionId: zeroRunning.id, reconciliation: { finalMaterials: [], releaseReservations: [], expectedFingerprint: zeroPreview.fingerprint },
    })
    expect(zeroDoneResp.status, await zeroDoneResp.clone().text()).toBe(200)
    const zeroDone = inpatientSurgeryResponseSchema.parse(await zeroDoneResp.json()).data.executions.find(item => item.id === zeroRunning.id)!
    expect(zeroDone.note).toBe('最终耗材经核实无差额，按计划完成手术')

    // 2. start 偏离术式填写了变更原因，complete 免填时保留开始原因且不误标“按计划完成手术”
    const deviatedReq = await makeReady('术式变更开始后零耗材完术')
    const deviatedStarted = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: deviatedReq.id, expectedRequestVersion: deviatedReq.version, procedureId: 'hospital-surgery-5', catalogVersion: 1,
      note: '术中探查改行胆囊切除',
    })).json()).data
    const deviatedRunning = deviatedStarted.inProgress.find(item => item.requestId === deviatedReq.id)!
    const deviatedPreview = await previewCompletion(s, {
      requestId: deviatedReq.id, expectedRequestVersion: deviatedStarted.requests.find(r => r.id === deviatedReq.id)!.version,
      executionId: deviatedRunning.id, finalMaterials: [], releaseReservations: [],
    })
    const deviatedDoneResp = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: deviatedReq.id, expectedRequestVersion: deviatedStarted.requests.find(r => r.id === deviatedReq.id)!.version,
      executionId: deviatedRunning.id, reconciliation: { finalMaterials: [], releaseReservations: [], expectedFingerprint: deviatedPreview.fingerprint },
    })
    expect(deviatedDoneResp.status, await deviatedDoneResp.clone().text()).toBe(200)
    const deviatedDone = inpatientSurgeryResponseSchema.parse(await deviatedDoneResp.json()).data.executions.find(item => item.id === deviatedRunning.id)!
    expect(deviatedDone.note).toBe('术中探查改行胆囊切除；最终耗材经核实无差额，按术中调整术式完成手术')
    const deviatedProcedure = fhirResourceSchema.parse(await (await s.request(s.doctor, `/fhir/R5/Procedure/${deviatedRunning.id}`)).json())
    expect(z.object({ note: z.array(z.object({ text: z.string() })) }).loose().parse(deviatedProcedure).note.map(n => n.text))
      .toEqual(['术中探查改行胆囊切除', '最终耗材经核实无差额，按术中调整术式完成手术'])

    // 3. 已确认 InpatientMaterialPlan：覆盖 execute 缺项拦截、complete 少用拦截与术中已解释多用免填
    const planReq = await makeReady('确认术前耗材清单分支', 'hospital-surgery-8')
    const encounterVersion = inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).encounterVersion
    const stentResResp = await s.request(s.doctor, `${s.path}/material-reservations`, {
      encounterVersion, requestId: planReq.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reason: '清单支架预留',
    })
    expect(stentResResp.status).toBe(200)
    const stentRes = inpatientMaterialReservationListSchema.parse((await stentResResp.json()).data).reservations.find(item => item.requestId === planReq.id)!
    const authCtx = z.object({ actor: z.object({ workspaceId: z.string(), epoch: z.string() }) }).loose()
      .parse(await (await s.request(s.doctor, '/api/auth/context')).json()).actor
    const estimateTaskId = z.object({ task_id: z.string() }).parse(
      s.runtime.database.driver.prepare('SELECT task_id FROM inpatient_material_estimate WHERE workspace_id=? AND epoch=? AND request_id=?')
        .get(authCtx.workspaceId, authCtx.epoch, planReq.id),
    ).task_id
    const planSnapshot = {
      reference: 'InpatientMaterialPlan/plan-confirm-1',
      requestId: planReq.id,
      source: 'material-estimate',
      sourceId: estimateTaskId,
      sourceVersion: 1,
      basisFingerprint: 'a'.repeat(64),
      sources: { requestId: planReq.id, evidencePackageId: 'synthetic-pkg', evidencePackageVersion: '1', materialEvidence: [] },
      confirmedBy: 'doctor',
      confirmedAt: '2026-08-25T01:30:00+08:00',
      supersedes: null,
      reservationIds: [stentRes.id],
      items: [
        { materialId: 'hospital-material-stent', catalogVersion: 1, display: '合成演示冠脉支架', specification: '合成规格', quantity: 1, unit: '个', unitPriceFen: 80000, estimatedFen: 80000, reason: '按计划', quantityBasis: '单支病变', evidenceIds: ['ev-stent'] },
        { materialId: 'hospital-material-suture', catalogVersion: 1, display: '合成演示缝合材料', specification: '合成规格', quantity: 1, unit: '包', unitPriceFen: 2000, estimatedFen: 2000, reason: '按计划', quantityBasis: '创口缝合', evidenceIds: ['ev-suture'] },
      ],
    }
    s.runtime.database.driver.prepare('INSERT INTO inpatient_material_plan_confirmation(workspace_id,epoch,admission_id,request_id,confirmation_id,estimate_id,draft_revision,snapshot_json) VALUES(?,?,?,?,?,?,?,?)')
      .run(authCtx.workspaceId, authCtx.epoch, s.admission.id, planReq.id, 'plan-confirm-1', estimateTaskId, 1, JSON.stringify(planSnapshot))

    // 虽然活动预留仅有 stent×1 且已完整关联，但少于已确认清单中的 suture×1，execute 省略 note 须拒绝
    const executeMissingPlanItem = await s.request(s.doctor, `${s.path}/surgeries/execute`, {
      requestId: planReq.id, expectedRequestVersion: planReq.version, procedureId: 'hospital-surgery-8', catalogVersion: 1,
      materials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reservationId: stentRes.id }],
    })
    expect(executeMissingPlanItem.status).toBe(400)
    expect(apiErrorSchema.parse(await executeMissingPlanItem.json()).error.code).toBe('INPATIENT_SURGERY_NOTE_REQUIRED')

    // 开始手术并仅登记 stent×1（少于确认清单中的 suture×1），preview-completion 与旧式 complete 省略 note 均须拒绝
    let planState = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
      requestId: planReq.id, expectedRequestVersion: planReq.version, procedureId: 'hospital-surgery-8', catalogVersion: 1,
    })).json()).data
    const planExec = planState.inProgress.find(item => item.requestId === planReq.id)!
    planState = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version, executionId: planExec.id,
      material: { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, reservationId: stentRes.id, expectedReservationVersion: stentRes.version },
    })).json()).data
    const stentUse = planState.inProgress.find(item => item.id === planExec.id)!.materials[0]!
    expect((await s.request(s.doctor, `${s.path}/surgeries/preview-completion`, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version, executionId: planExec.id,
      finalMaterials: [{ materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, materialUseIds: [stentUse.id], reservationId: stentRes.id, expectedReservationVersion: stentRes.version + 1 }],
      releaseReservations: [],
    })).status).toBe(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version, executionId: planExec.id,
    })).status).toBe(400)

    // 术中再登记 suture×2（附带超计划原因），完术 deltaQuantity===0 省略 note 放行并写入“偏离原因已在术中登记”
    planState = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/record-material`, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version, executionId: planExec.id,
      note: '术中创面渗血加缝一包', material: { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2 },
    })).json()).data
    const planUses = planState.inProgress.find(item => item.id === planExec.id)!.materials
    const planFinalMaterials = [
      { materialId: 'hospital-material-stent', catalogVersion: 1, quantity: 1, materialUseIds: [planUses[0]!.id], reservationId: stentRes.id, expectedReservationVersion: stentRes.version + 1 },
      { materialId: 'hospital-material-suture', catalogVersion: 1, quantity: 2, materialUseIds: [planUses[1]!.id] },
    ]
    const planPreview = await previewCompletion(s, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version,
      executionId: planExec.id, finalMaterials: planFinalMaterials, releaseReservations: [],
    })
    const planCompletedResp = await s.request(s.doctor, `${s.path}/surgeries/complete`, {
      requestId: planReq.id, expectedRequestVersion: planState.requests.find(r => r.id === planReq.id)!.version,
      executionId: planExec.id, reconciliation: { finalMaterials: planFinalMaterials, releaseReservations: [], expectedFingerprint: planPreview.fingerprint },
    })
    expect(planCompletedResp.status, await planCompletedResp.clone().text()).toBe(200)
    const planCompleted = inpatientSurgeryResponseSchema.parse(await planCompletedResp.json()).data.executions.find(item => item.id === planExec.id)!
    expect(planCompleted.note).toBe('最终用量按术中已登记量核实，偏离原因已在术中登记')
  })

  it('手术目录提供院内手术地点与有效临床医师候选，手术申请六要素校验并投影 FHIR R5 ServiceRequest', async () => {
    const s = await setup(), medicalRecords = await s.login('medical-records')
    for (const cookie of [s.doctor, s.nurse, medicalRecords]) {
      expect((await s.request(cookie, '/api/his/v1/inpatient/surgery-catalog')).status).toBe(200)
    }
    expect((await s.request(s.cashier, '/api/his/v1/inpatient/surgery-catalog')).status).toBe(403)
    expect((await s.request(medicalRecords, `${s.path}/surgeries`)).status).toBe(200)
    const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    expect(catalog.locations.map(item => item.id)).toEqual([
      'location-catheterization-lab',
      'location-operating-center',
      'location-endoscopy-suite',
      'location-outpatient-or',
    ])
    const practitionerIds = catalog.practitioners.map(item => item.id)
    expect(practitionerIds).toEqual(expect.arrayContaining([
      'practitioner-inpatient-doctor',
      'practitioner-surgeon-chief',
      'practitioner-surgeon-attending',
    ]))
    expect(practitionerIds).not.toContain('practitioner-ward-nurse')
    expect(practitionerIds).not.toContain('practitioner-cashier')

    // 停用普通临床医生的 PractitionerRole（Practitioner 本身仍 active）后，目录与手术申请均立即排除该医生
    if (practitionerIds.includes('practitioner-outpatient-doctor')) {
      const auth = z.object({ actor: z.object({ workspaceId: z.string(), epoch: z.string() }) }).loose()
        .parse(await (await s.request(s.doctor, '/api/auth/context')).json()).actor
      const roleRows = z.array(z.object({ resource_id: z.string(), content_json: z.string() })).parse(
        s.runtime.database.driver.prepare(`
          SELECT resource_id, content_json FROM fhir_resource
          WHERE workspace_id=? AND epoch=? AND resource_type='PractitionerRole' AND deleted=0
        `).all(auth.workspaceId, auth.epoch),
      ).filter(row => row.content_json.includes('Practitioner/practitioner-outpatient-doctor'))
      for (const row of roleRows) {
        const deactivated = { ...(JSON.parse(row.content_json) as Record<string, unknown>), active: false }
        s.runtime.database.driver.prepare(`
          UPDATE fhir_resource SET content_json=? WHERE workspace_id=? AND epoch=? AND resource_type='PractitionerRole' AND resource_id=?
        `).run(JSON.stringify(deactivated), auth.workspaceId, auth.epoch, row.resource_id)
      }
      const afterRoleOff = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
      expect(afterRoleOff.practitioners.map(item => item.id)).not.toContain('practitioner-outpatient-doctor')

      // 软删除手术地点或专职手术医师后重新执行环境种子（模拟重启幂等初始化），不触发 fhir_history 主键冲突且不复活已删资源
      s.runtime.database.driver.prepare(`
        UPDATE fhir_resource SET deleted=1 WHERE workspace_id=? AND epoch=? AND resource_type='Location' AND resource_id='location-outpatient-or'
      `).run(auth.workspaceId, auth.epoch)
      s.runtime.database.driver.prepare(`
        UPDATE fhir_resource SET deleted=1 WHERE workspace_id=? AND epoch=? AND resource_type='Practitioner' AND resource_id='practitioner-surgeon-attending'
      `).run(auth.workspaceId, auth.epoch)
      seedInpatientEnvironmentFromPorts(
        new HospitalCatalogRepository(s.runtime.database),
        new FhirRepository(s.runtime.database),
        auth,
        [],
        {
          resolveMedicationDoseBasis: standardMedicationDoseBasis,
          resolveMedicationRoutes: standardMedicationRoutes,
          resolveMedicationSafety: standardMedicationSafety,
          resolvePackageInsert: standardMedicationPackageInsert,
          surgeryCatalog: syntheticInpatientSurgeryCatalog,
        },
      )
      const afterReseed = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
      expect(afterReseed.locations.map(item => item.id)).not.toContain('location-outpatient-or')
      expect(afterReseed.practitioners.map(item => item.id)).not.toContain('practitioner-surgeon-attending')
      s.runtime.database.driver.prepare(`
        UPDATE fhir_resource SET deleted=0 WHERE workspace_id=? AND epoch=? AND resource_type='Location' AND resource_id='location-outpatient-or'
      `).run(auth.workspaceId, auth.epoch)
      s.runtime.database.driver.prepare(`
        UPDATE fhir_resource SET deleted=0 WHERE workspace_id=? AND epoch=? AND resource_type='Practitioner' AND resource_id='practitioner-surgeon-attending'
      `).run(auth.workspaceId, auth.epoch)
    }

    const baseRequest = {
      encounterVersion: s.admission.versionId,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      surgeryType: 'emergency' as const,
      plannedFor: '2026-08-25T01:30:00.000Z',
      locationId: 'location-catheterization-lab' as const,
      surgeonPractitionerId: 'practitioner-surgeon-chief',
      assistantPractitionerId: 'practitioner-surgeon-attending',
      anesthesiaMethod: 'local-sedation' as const,
      preopOrderPolicy: 'continue-active' as const,
      reason: '急性胸痛急诊冠脉造影评估',
    }
    expect((await s.request(s.doctor, `${s.path}/surgeries/request`, {
      encounterVersion: s.admission.versionId,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      plannedFor: '2026-08-25T01:30:00.000Z',
      reason: '缺少六要素旧入参应拒绝',
    })).status).toBe(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/request`, {
      ...baseRequest,
      assistantPractitionerId: baseRequest.surgeonPractitionerId,
    })).status).toBe(400)
    for (const invalidPractitioner of ['practitioner-ward-nurse', 'practitioner-cashier', 'practitioner-non-existent']) {
      const badSurgeon = await s.request(s.doctor, `${s.path}/surgeries/request`, { ...baseRequest, surgeonPractitionerId: invalidPractitioner })
      expect(badSurgeon.status).toBe(409)
      expect(apiErrorSchema.parse(await badSurgeon.json()).error.code).toBe('INPATIENT_SURGERY_PRACTITIONER_INVALID')
      const badAssistant = await s.request(s.doctor, `${s.path}/surgeries/request`, { ...baseRequest, assistantPractitionerId: invalidPractitioner })
      expect(badAssistant.status).toBe(409)
      expect(apiErrorSchema.parse(await badAssistant.json()).error.code).toBe('INPATIENT_SURGERY_PRACTITIONER_INVALID')
    }

    const createdResp = await s.request(s.doctor, `${s.path}/surgeries/request`, baseRequest)
    expect(createdResp.status, await createdResp.clone().text()).toBe(200)
    const created = inpatientSurgeryResponseSchema.parse(await createdResp.json()).data.requests[0]!
    expect(created).toMatchObject({
      surgeryType: 'emergency',
      location: { id: 'location-catheterization-lab', name: '导管室' },
      surgeon: { id: 'practitioner-surgeon-chief', name: '林海', title: '主任医师' },
      assistant: { id: 'practitioner-surgeon-attending', name: '陈铭', title: '主治医师' },
      anesthesiaMethod: 'local-sedation',
    })
    const serviceRequest = z.object({
      priority: z.string(),
      category: z.array(z.object({ coding: z.array(z.object({ code: z.string() })) })),
      location: z.array(z.object({ reference: z.object({ reference: z.string(), display: z.string() }) })),
      performer: z.array(z.object({
        reference: z.string(),
        display: z.string(),
        extension: z.array(z.object({ url: z.string(), valueCode: z.string() })),
      })),
      orderDetail: z.array(z.object({
        parameter: z.array(z.object({
          code: z.object({ coding: z.array(z.object({ code: z.string() })) }),
          valueCodeableConcept: z.object({ coding: z.array(z.object({ code: z.string() })) }),
        })),
      })),
    }).loose().parse(await (await s.request(s.doctor, `/fhir/R5/ServiceRequest/${created.id}`)).json())
    expect(serviceRequest.priority).toBe('stat')
    expect(serviceRequest.category[0]!.coding[0]!.code).toBe('emergency')
    expect(serviceRequest.location).toEqual([{ reference: { reference: 'Location/location-catheterization-lab', display: '导管室' } }])
    expect(serviceRequest.performer).toEqual([
      {
        reference: 'Practitioner/practitioner-surgeon-chief',
        display: '林海',
        extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/surgery-performer-role', valueCode: 'primary-surgeon' }],
      },
      {
        reference: 'Practitioner/practitioner-surgeon-attending',
        display: '陈铭',
        extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/surgery-performer-role', valueCode: 'first-assistant' }],
      },
    ])
    expect(serviceRequest.orderDetail[0]!.parameter[0]!.code.coding[0]!.code).toBe('anesthesia-method')
    expect(serviceRequest.orderDetail[0]!.parameter[0]!.valueCodeableConcept.coding[0]!.code).toBe('local-sedation')
  })

  it('一术一议结构化知情同意书按术式差异化渲染并固化患者与主诊断快照，不漂移下游指纹且兼容历史旧行', async () => {
    const s = await setup()
    const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json())
    const byCode = (code: string) => catalog.procedures.find(item => item.coding.code === code)!

    // 1. 主诊断确认前：88.5500 冠脉造影签署（本人），核验下游耗材测算 basisFingerprint 与病案首页 sourcesHash 零漂移
    const angioProc = byCode('88.5500')
    const angioCreated = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/request`, {
      encounterVersion: s.admission.versionId,
      procedureId: angioProc.id,
      catalogVersion: angioProc.version,
      surgeryType: 'elective',
      plannedFor: '2026-08-25T01:00:00.000Z',
      locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor',
      anesthesiaMethod: 'local-infiltration',
      preopOrderPolicy: 'continue-active',
      reason: '胸闷待查行冠脉造影明确血管病变',
    })).json()).data.requests[0]!

    const recordBefore = z.object({ sourcesHash: z.string() }).loose()
      .parse(await (await s.request(s.doctor, `${s.path}/record`)).json()).sourcesHash

    // 旧版缺结构化签署字段与委托签署缺关系均须 400 拦截
    expect((await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: angioCreated.id, expectedRequestVersion: angioCreated.version, note: '旧版仅备注',
    })).status).toBe(400)
    expect((await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: angioCreated.id, expectedRequestVersion: angioCreated.version, expectedDiagnosisRevision: 0,
      signerRole: 'family-proxy', signerName: '李家属', patientChoice: 'agree',
    })).status).toBe(400)

    // 预期诊断修订版本与当前正式诊断不一致时 409 拦截，防止审阅正文与落盘快照错位
    const staleBeforeConfirm = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: angioCreated.id,
      expectedRequestVersion: angioCreated.version,
      expectedDiagnosisRevision: 1,
      signerRole: 'patient',
      signerName: s.patient.name,
      patientChoice: 'agree',
      note: '过期诊断版本测试',
    })
    expect(staleBeforeConfirm.status).toBe(409)
    expect(apiErrorSchema.parse(await staleBeforeConfirm.json()).error.code).toBe('INPATIENT_SURGERY_CONFLICT')

    const angioConsentResp = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: angioCreated.id,
      expectedRequestVersion: angioCreated.version,
      expectedDiagnosisRevision: 0,
      signerRole: 'patient',
      signerName: s.patient.name,
      patientChoice: 'agree',
      note: '患者已充分阅读并签署',
    })
    expect(angioConsentResp.status, await angioConsentResp.clone().text()).toBe(200)
    const angioConsented = inpatientSurgeryResponseSchema.parse(await angioConsentResp.json()).data.requests[0]!
    expect(angioConsented.consentConfirmation?.document).toMatchObject({
      templateId: 'coronary-angiography',
      title: '冠状动脉造影术知情同意书',
      primaryDiagnosis: null,
      patient: { name: s.patient.name, gender: 'female', birthDate: '1980-01-01' },
      signature: { signerRole: 'patient', signerName: s.patient.name, signerRelationship: null, patientChoice: 'agree' },
    })
    expect(angioConsented.consentConfirmation?.document?.renderedText).toContain('尚未确认住院主诊断')
    expect(angioConsented.consentConfirmation?.document?.renderedText).not.toContain('合成临床教学文书模板')
    expect(angioConsented.consentConfirmation?.document?.disclaimer).toBeUndefined()

    const authCtx = z.object({ actor: z.object({ workspaceId: z.string(), epoch: z.string() }) }).loose()
      .parse(await (await s.request(s.doctor, '/api/auth/context')).json()).actor
    const estimateWithStructuredDoc = z.object({ estimates: z.array(z.object({ requestId: z.string(), basisFingerprint: z.string() })) }).loose()
      .parse(await (await s.request(s.doctor, `${s.path}/material-estimates`)).json())
      .estimates.find(item => item.requestId === angioCreated.id)!.basisFingerprint
    const fullConsentJson = z.object({ consent_confirmation_json: z.string() }).parse(
      s.runtime.database.driver.prepare('SELECT consent_confirmation_json FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND request_id=?')
        .get(authCtx.workspaceId, authCtx.epoch, angioCreated.id),
    ).consent_confirmation_json
    s.runtime.database.driver.prepare('UPDATE inpatient_surgery_request SET consent_confirmation_json=? WHERE workspace_id=? AND epoch=? AND request_id=?').run(
      JSON.stringify({ actorId: 'doctor', practitionerRoleId: 'practitioner-role-inpatient-doctor', recordedAt: '2026-08-24T09:00:00+08:00', note: '纯备注对照' }),
      authCtx.workspaceId, authCtx.epoch, angioCreated.id,
    )
    const estimateWithoutStructuredDoc = z.object({ estimates: z.array(z.object({ requestId: z.string(), basisFingerprint: z.string() })) }).loose()
      .parse(await (await s.request(s.doctor, `${s.path}/material-estimates`)).json())
      .estimates.find(item => item.requestId === angioCreated.id)!.basisFingerprint
    expect(estimateWithStructuredDoc).toBe(estimateWithoutStructuredDoc)
    s.runtime.database.driver.prepare('UPDATE inpatient_surgery_request SET consent_confirmation_json=? WHERE workspace_id=? AND epoch=? AND request_id=?')
      .run(fullConsentJson, authCtx.workspaceId, authCtx.epoch, angioCreated.id)
    const recordAfter = z.object({ sourcesHash: z.string() }).loose()
      .parse(await (await s.request(s.doctor, `${s.path}/record`)).json()).sourcesHash
    expect(recordAfter).toBe(recordBefore)

    // 已确认同意书不可再次篡改重签
    const duplicateConsent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: angioCreated.id,
      expectedRequestVersion: angioConsented.version,
      expectedDiagnosisRevision: 0,
      signerRole: 'patient',
      signerName: s.patient.name,
      patientChoice: 'agree',
    })
    expect(duplicateConsent.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateConsent.json()).error.code).toBe('INPATIENT_SURGERY_CONFLICT')

    // 2. 确认住院主诊断后，分别验证 36.0700（DES PCI + 家属委托 + 个体化风险）、00.6600x008（球囊扩张）与 47.0100（外科通用）三类差异化模板
    const diagResp = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, {
      encounterVersion: s.admission.versionId,
      expectedRevision: 0,
      entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary', admissionCondition: '1' }],
    })
    expect(diagResp.status).toBe(200)
    let encounterVersion = (await diagResp.json()).data.encounterVersion as string

    const templateMatrix = [
      {
        code: '36.0700',
        locationId: 'location-catheterization-lab' as const,
        anesthesiaMethod: 'local-infiltration' as const,
        expectedTemplateId: 'coronary-des-pci',
        expectedTitle: '经皮冠状动脉药物洗脱支架置入术知情同意书',
        expectedRiskKeyword: '支架内血栓',
        signerRole: 'family-proxy' as const,
        signerName: '张受托',
        signerRelationship: '配偶',
        individualizedRisks: '患者合并轻度肾功能不全，术后需水化监测对比剂肾病风险。',
      },
      {
        code: '00.6600x008',
        locationId: 'location-catheterization-lab' as const,
        anesthesiaMethod: 'local-infiltration' as const,
        expectedTemplateId: 'coronary-balloon-pci',
        expectedTitle: '经皮冠状动脉球囊扩张成形术知情同意书',
        expectedRiskKeyword: '急性血管弹性回缩',
        signerRole: 'patient' as const,
        signerName: s.patient.name,
      },
      {
        code: '47.0100',
        locationId: 'location-operating-center' as const,
        anesthesiaMethod: 'general' as const,
        expectedTemplateId: 'general-surgery',
        expectedTitle: '手术知情同意书',
        expectedRiskKeyword: '中转开腹',
        signerRole: 'patient' as const,
        signerName: s.patient.name,
      },
    ]

    for (const spec of templateMatrix) {
      const proc = byCode(spec.code)
      const reqResp = await s.request(s.doctor, `${s.path}/surgeries/request`, {
        encounterVersion,
        procedureId: proc.id,
        catalogVersion: proc.version,
        surgeryType: 'semi-elective',
        plannedFor: '2026-08-25T03:00:00.000Z',
        locationId: spec.locationId,
        surgeonPractitionerId: 'practitioner-surgeon-chief',
        assistantPractitionerId: 'practitioner-inpatient-doctor',
        anesthesiaMethod: spec.anesthesiaMethod,
        preopOrderPolicy: 'continue-active',
        reason: `合成验证 ${spec.code} 一术一议模板`,
      })
      expect(reqResp.status, await reqResp.clone().text()).toBe(200)
      const reqData = inpatientSurgeryResponseSchema.parse(await reqResp.json()).data
      encounterVersion = reqData.encounterVersion
      const createdRow = reqData.requests.find(item => item.plannedProcedure.coding.code === spec.code)!
      const staleDiagSign = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
        requestId: createdRow.id,
        expectedRequestVersion: createdRow.version,
        expectedDiagnosisRevision: 0,
        signerRole: spec.signerRole,
        signerName: spec.signerName,
        ...(spec.signerRelationship ? { signerRelationship: spec.signerRelationship } : {}),
        patientChoice: 'agree',
      })
      expect(staleDiagSign.status).toBe(409)
      expect(apiErrorSchema.parse(await staleDiagSign.json()).error.code).toBe('INPATIENT_SURGERY_CONFLICT')

      const signResp = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
        requestId: createdRow.id,
        expectedRequestVersion: createdRow.version,
        expectedDiagnosisRevision: 1,
        signerRole: spec.signerRole,
        signerName: spec.signerName,
        ...(spec.signerRelationship ? { signerRelationship: spec.signerRelationship } : {}),
        ...(spec.individualizedRisks ? { individualizedRisks: spec.individualizedRisks } : {}),
        patientChoice: 'agree',
      })
      expect(signResp.status, await signResp.clone().text()).toBe(200)
      const signedRow = inpatientSurgeryResponseSchema.parse(await signResp.json()).data.requests.find(item => item.id === createdRow.id)!
      const doc = signedRow.consentConfirmation!.document!
      expect(doc.templateId).toBe(spec.expectedTemplateId)
      expect(doc.title).toBe(spec.expectedTitle)
      expect(doc.primaryDiagnosis).not.toBeNull()
      expect(doc.commonRisks.join(' ')).toContain(spec.expectedRiskKeyword)
      expect(doc.individualizedRisks).toBe(spec.individualizedRisks ?? null)
      expect(doc.signature).toMatchObject({
        signerRole: spec.signerRole,
        signerName: spec.signerName,
        signerRelationship: spec.signerRelationship ?? null,
        patientChoice: 'agree',
      })
    }

    // 3. 历史旧记录（六要素可空列为 NULL 且旧 consent_confirmation_json 无 document）零破坏读取兼容
    s.runtime.database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET surgery_type=NULL, location_json=NULL, surgeon_json=NULL, assistant_json=NULL, anesthesia_method=NULL,
          consent_confirmation_json=?
      WHERE workspace_id=? AND epoch=? AND request_id=?
    `).run(
      JSON.stringify({
        actorId: 'legacy-doctor',
        practitionerRoleId: 'practitioner-role-inpatient-doctor',
        recordedAt: '2026-08-24T09:00:00+08:00',
        note: '历史版本纯备注同意确认',
      }),
      authCtx.workspaceId,
      authCtx.epoch,
      angioCreated.id,
    )
    const legacyCompatible = inpatientSurgerySchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries`)).json())
    const legacyRow = legacyCompatible.requests.find(item => item.id === angioCreated.id)!
    expect(legacyRow.surgeryType).toBeUndefined()
    expect(legacyRow.location).toBeUndefined()
    expect(legacyRow.surgeon).toBeUndefined()
    expect(legacyRow.anesthesiaMethod).toBeUndefined()
    expect(legacyRow.consentConfirmation).toEqual({
      actorId: 'legacy-doctor',
      practitionerRoleId: 'practitioner-role-inpatient-doctor',
      recordedAt: '2026-08-24T09:00:00+08:00',
      note: '历史版本纯备注同意确认',
    })
  })

  it('SQLite 0120 非空迁移保留下游五张外键表，升级后历史 requested 申请可续签结构化同意书且历史回执正常重放', async () => {
    const migrationDir = await mkdtemp(join(tmpdir(), 'clinmesh-0120-migration-'))
    const migrationFile = '0120_surgery-notice-and-consent.sql'
    const db = openClinMeshDatabase({ databasePath: join(migrationDir, 'hospital.sqlite'), busyTimeoutMs: 5000 })
    try {
      const preMigrations = join(migrationDir, 'pre-0120')
      await mkdir(preMigrations)
      await Promise.all(
        (await readdir('drizzle'))
          .filter(file => file.endsWith('.sql') && file < migrationFile)
          .map(file => copyFile(join('drizzle', file), join(preMigrations, file))),
      )
      applyMigrations(db, preMigrations)
      const scope = { workspaceId: 'synthetic-0120', epoch: 'epoch-1', scenarioRunId: 'run-1' }
      const now = '2026-11-20T09:00:00.000Z'
      new WorkspaceRepository(db).install({ ...scope, scenarioId: 'synthetic-0120', workspaceName: '合成0120手术迁移' })
      db.driver.prepare("INSERT INTO scenario_definition(scenario_id,version,kind,schema_version) VALUES('synthetic-0120','1','candidate','1')").run()
      db.driver.prepare("INSERT INTO scenario_epoch_state(workspace_id,epoch,scenario_run_id,scenario_id,deterministic_seed,virtual_time,initial_state_hash) VALUES(?,?,'run-1','synthetic-0120',1,?,?)")
        .run(scope.workspaceId, scope.epoch, now, '0'.repeat(64))
      db.driver.prepare("INSERT INTO inpatient_ward(workspace_id,epoch,ward_id,organization_id,name) VALUES(?,?,'ward-1','org-1','合成病区')")
        .run(scope.workspaceId, scope.epoch)
      db.driver.prepare(`
        INSERT INTO inpatient_admission(workspace_id,epoch,admission_id,patient_id,inpatient_number,admission_route,ward_id,organization_id,status,financial_status,record_status,registered_at,admitted_at)
        VALUES(?,?,'adm-1','pat-1','ZY-0120','direct','ward-1','org-1','admitted','open','open',?,?)
      `).run(scope.workspaceId, scope.epoch, now, now)
      const procJson = JSON.stringify({ id: 'proc-1', version: 1, coding: { system: 'urn:clinmesh:classification:icd-9-cm-3-clinical', version: '3.0', code: '88.5500', display: '用单根导管的冠状动脉造影术', category: '诊断性操作', releaseId: 'clinmesh-surgery-subset-2026-10-20', sourceUrl: 'https://example.com/s', sourceSha256: 'a'.repeat(64), sourceLocator: 's' }, chargeDefinition: { id: 'c-1', priceFen: 10000, unit: '次', synthetic: true, trigger: 'execution' } })
      db.driver.prepare(`
        INSERT INTO inpatient_surgery_request(workspace_id,epoch,request_id,admission_id,version,status,planned_procedure_json,planned_for,reason,requested_at,requested_by,organization_id,consent_confirmation_json)
        VALUES(?,?,'req-done','adm-1',3,'completed',?,?,'旧版已完成手术',?,'doctor','org-1',?)
      `).run(scope.workspaceId, scope.epoch, procJson, now, now, JSON.stringify({ actorId: 'doctor', practitionerRoleId: 'role-doctor', recordedAt: now, note: '旧版纯备注同意书' }))
      db.driver.prepare(`
        INSERT INTO inpatient_surgery_request(workspace_id,epoch,request_id,admission_id,version,status,planned_procedure_json,planned_for,reason,requested_at,requested_by,organization_id)
        VALUES(?,?,'req-inflight','adm-1',1,'requested',?,?,'旧版在途待准备手术',?,'doctor','org-1')
      `).run(scope.workspaceId, scope.epoch, procJson, now, now)
      db.driver.prepare(`
        INSERT INTO inpatient_surgery_execution(workspace_id,epoch,execution_id,request_id,admission_id,actual_procedure_json,performed_at,performed_by,practitioner_role_id,organization_id,note,status,completed_at)
        VALUES(?,?,'exec-done','req-done','adm-1',?,?,'doctor','role-doctor','org-1','旧版执行','completed',?)
      `).run(scope.workspaceId, scope.epoch, procJson, now, now)
      db.driver.prepare(`
        INSERT INTO inpatient_material_estimate(workspace_id,epoch,task_id,admission_id,request_id,version,context_json,authorization_operation,basis_json,basis_fingerprint,status,automatic_pending,created_at)
        VALUES(?,?,'est-1','adm-1','req-done',1,'{}','inpatient.surgery.request','{}','f1','active',0,?)
      `).run(scope.workspaceId, scope.epoch, now)
      db.driver.prepare(`
        INSERT INTO inpatient_material_plan_confirmation(workspace_id,epoch,admission_id,request_id,confirmation_id,estimate_id,draft_revision,snapshot_json)
        VALUES(?,?,'adm-1','req-done','conf-1','est-1',1,'{}')
      `).run(scope.workspaceId, scope.epoch)
      db.driver.prepare(`
        INSERT INTO inpatient_pci_selection_draft(workspace_id,epoch,admission_id,request_id,draft_json)
        VALUES(?,?,'adm-1','req-inflight','{}')
      `).run(scope.workspaceId, scope.epoch)
      db.driver.prepare(`
        INSERT INTO inpatient_guideline_advice(workspace_id,epoch,task_id,admission_id,topic_id,request_id,version,context_json,basis_json,basis_fingerprint,trigger,status,created_at)
        VALUES(?,?,'guide-1','adm-1','pci-stent','req-inflight',1,'{}','{}','f2','automatic','succeeded',?)
      `).run(scope.workspaceId, scope.epoch, now)

      expect(applyMigrations(db).applied).toEqual([migrationFile, '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
      expect(db.driver.pragma('foreign_key_check')).toEqual([])
      const migratedRows = z.array(z.object({
        request_id: z.string(),
        surgery_type: z.null(),
        location_json: z.null(),
        surgeon_json: z.null(),
        assistant_json: z.null(),
        anesthesia_method: z.null(),
      })).parse(db.driver.prepare('SELECT request_id, surgery_type, location_json, surgeon_json, assistant_json, anesthesia_method FROM inpatient_surgery_request ORDER BY request_id').all())
      expect(migratedRows.map(r => r.request_id)).toEqual(['req-done', 'req-inflight'])
    } finally {
      db.close()
      await rm(migrationDir, { recursive: true })
    }

    // 验证升级前处于 requested（六要素列全为 NULL）的在途申请可正常办理 confirm-consent，且历史 command_receipt 支持查询与旧入参 POST 幂等重放
    const s = await setup()
    const auth = z.object({
      actor: z.object({
        actorId: z.string(),
        practitionerId: z.string().optional(),
        practitionerRoleId: z.string(),
        roleCode: z.string(),
        organizationId: z.string().optional(),
        locationId: z.string().optional(),
        workspaceId: z.string(),
        epoch: z.string(),
        scenarioRunId: z.string(),
      }),
    }).loose().parse(await (await s.request(s.doctor, '/api/auth/context')).json()).actor as ActorContext
    const requestReceiptKey = `legacy-request-${randomUUID()}`
    const created = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/request`, {
      encounterVersion: s.admission.versionId,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      surgeryType: 'elective',
      plannedFor: '2026-08-25T02:00:00.000Z',
      locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor',
      anesthesiaMethod: 'local-infiltration',
      preopOrderPolicy: 'continue-active',
      reason: '模拟 0120 升级前在途申请',
    }, requestReceiptKey)).json()).data.requests[0]!

    s.runtime.database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET surgery_type=NULL, location_json=NULL, surgeon_json=NULL, assistant_json=NULL, anesthesia_method=NULL
      WHERE workspace_id=? AND epoch=? AND request_id=?
    `).run(auth.workspaceId, auth.epoch, created.id)

    const legacyConsentBody = {
      requestId: created.id,
      expectedRequestVersion: created.version,
      note: '旧版持久回执无六要素与无结构化正文',
    }
    const legacyConsentHash = commandRequestHash({
      context: auth,
      expectedVersions: {},
      input: { admissionId: s.admission.id, ...legacyConsentBody },
      operation: 'inpatient.surgery.confirm-consent',
    })
    const legacyReceiptKey = `legacy-consent-${randomUUID()}`
    const legacyReceiptBody = {
      auditId: 'legacy-audit-1',
      requestId: 'legacy-req-trace-1',
      effects: [],
      warnings: [],
      data: {
        admissionId: s.admission.id,
        encounterVersion: s.admission.versionId,
        virtualTime: '2026-08-24T09:00:00+08:00',
        requests: [{
          id: created.id,
          admissionId: s.admission.id,
          version: 2,
          status: 'requested',
          plannedProcedure: created.plannedProcedure,
          plannedFor: created.plannedFor,
          reason: created.reason,
          requestedAt: created.requestedAt,
          requestedBy: created.requestedBy,
          organizationId: created.organizationId,
          consentConfirmation: {
            actorId: auth.actorId,
            practitionerRoleId: auth.practitionerRoleId,
            recordedAt: '2026-08-24T09:00:00+08:00',
            note: '旧版持久回执无六要素与无结构化正文',
          },
        }],
        executions: [],
        inProgress: [],
      },
    }
    s.runtime.database.driver.prepare(`
      INSERT INTO command_receipt(workspace_id,epoch,actor_id,practitioner_role_id,operation,idempotency_key,request_hash,status,response_json,created_at,updated_at)
      VALUES(?,?,?,?,'inpatient.surgery.confirm-consent',?,?, 'completed',?,?,?)
    `).run(auth.workspaceId, auth.epoch, auth.actorId, auth.practitionerRoleId, legacyReceiptKey, legacyConsentHash, JSON.stringify(legacyReceiptBody), '2026-08-24T09:00:00.000Z', '2026-08-24T09:00:00.000Z')

    // v2 客户端丢失响应后使用原幂等键与原 {requestId, expectedRequestVersion, note} 重试 POST 须 200 原样重放；改载荷报 409，新幂等键仍报 400
    const replayedLegacyConsent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, legacyConsentBody, legacyReceiptKey)
    expect(replayedLegacyConsent.status, await replayedLegacyConsent.clone().text()).toBe(200)
    const replayedLegacyConsentRequest = inpatientSurgeryResponseSchema.parse(await replayedLegacyConsent.json()).data.requests[0]!
    expect(replayedLegacyConsentRequest.consentConfirmation?.note).toContain('旧版持久回执')
    expect(replayedLegacyConsentRequest.preopOrderPolicy).toBe('continue-active')
    const conflictLegacyConsent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      ...legacyConsentBody,
      note: '篡改旧版回执备注',
    }, legacyReceiptKey)
    expect(conflictLegacyConsent.status).toBe(409)
    expect(apiErrorSchema.parse(await conflictLegacyConsent.json()).error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    expect((await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, legacyConsentBody)).status).toBe(400)

    // 同时验证升级前旧版三字段 surgeries/request 持久回执在同幂等键 POST 重试时 200 原样重放，新幂等键仍 400 拒绝
    const storedReqReceipt = z.object({ response_json: z.string() }).parse(
      s.runtime.database.driver.prepare('SELECT response_json FROM command_receipt WHERE workspace_id=? AND epoch=? AND operation=? AND idempotency_key=?')
        .get(auth.workspaceId, auth.epoch, 'inpatient.surgery.request', requestReceiptKey),
    )
    const degradedReqReceipt = JSON.parse(storedReqReceipt.response_json) as { data: { requests: Array<Record<string, unknown>> } }
    for (const field of ['surgeryType', 'location', 'surgeon', 'assistant', 'anesthesiaMethod', 'preopOrderPolicy']) {
      delete degradedReqReceipt.data.requests[0]![field]
    }
    const legacyV3RequestBody = {
      encounterVersion: s.admission.versionId,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      plannedFor: '2026-08-25T02:00:00.000Z',
      reason: '模拟 0120 升级前在途申请',
    }
    const legacyV3RequestHash = commandRequestHash({
      context: auth,
      expectedVersions: { [`Encounter/${s.admission.id}`]: s.admission.versionId },
      input: { admissionId: s.admission.id, ...legacyV3RequestBody },
      operation: 'inpatient.surgery.request',
    })
    s.runtime.database.driver.prepare('UPDATE command_receipt SET request_hash=?, response_json=? WHERE workspace_id=? AND epoch=? AND operation=? AND idempotency_key=?')
      .run(legacyV3RequestHash, JSON.stringify(degradedReqReceipt), auth.workspaceId, auth.epoch, 'inpatient.surgery.request', requestReceiptKey)
    const replayedLegacyReq = await s.request(s.doctor, `${s.path}/surgeries/request`, legacyV3RequestBody, requestReceiptKey)
    expect(replayedLegacyReq.status, await replayedLegacyReq.clone().text()).toBe(200)
    const replayedLegacyReqData = inpatientSurgeryResponseSchema.parse(await replayedLegacyReq.json()).data.requests[0]!
    expect(replayedLegacyReqData.surgeryType).toBeUndefined()
    expect(replayedLegacyReqData.preopOrderPolicy).toBe('continue-active')
    expect((await s.request(s.doctor, `${s.path}/surgeries/request`, legacyV3RequestBody)).status).toBe(400)

    // 同时验证升级前 v4/v5 六要素（含可选 standbyAdHocPci、无 preopOrderPolicy）持久回执在同幂等键重放返回 200，改载荷 409，新幂等键 400
    const legacyV5RequestKey = `legacy-v5-request-${randomUUID()}`
    const legacyV5RequestBody = {
      encounterVersion: s.admission.versionId,
      surgeryType: 'elective' as const,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      plannedFor: '2026-08-25T02:00:00.000Z',
      locationId: 'location-catheterization-lab' as const,
      surgeonPractitionerId: 'practitioner-inpatient-doctor',
      anesthesiaMethod: 'local-infiltration' as const,
      standbyAdHocPci: true,
      reason: '模拟 0122 升级前六要素无 preopOrderPolicy 回执',
    }
    const legacyV5RequestHash = commandRequestHash({
      context: auth,
      expectedVersions: { [`Encounter/${s.admission.id}`]: s.admission.versionId },
      input: { admissionId: s.admission.id, ...legacyV5RequestBody },
      operation: 'inpatient.surgery.request',
    })
    const legacyV5StoredReceipt = JSON.parse(storedReqReceipt.response_json) as { data: { requests: Array<Record<string, unknown>> } }
    delete legacyV5StoredReceipt.data.requests[0]!.preopOrderPolicy
    legacyV5StoredReceipt.data.requests[0]!.standbyAdHocPci = true
    s.runtime.database.driver.prepare(`
      INSERT INTO command_receipt(workspace_id,epoch,actor_id,practitioner_role_id,operation,idempotency_key,request_hash,status,response_json,created_at,updated_at)
      VALUES(?,?,?,?,'inpatient.surgery.request',?,?, 'completed',?,?,?)
    `).run(auth.workspaceId, auth.epoch, auth.actorId, auth.practitionerRoleId, legacyV5RequestKey, legacyV5RequestHash, JSON.stringify(legacyV5StoredReceipt), '2026-08-24T09:00:00.000Z', '2026-08-24T09:00:00.000Z')
    const replayedLegacyV5Req = await s.request(s.doctor, `${s.path}/surgeries/request`, legacyV5RequestBody, legacyV5RequestKey)
    expect(replayedLegacyV5Req.status, await replayedLegacyV5Req.clone().text()).toBe(200)
    const replayedLegacyV5Data = inpatientSurgeryResponseSchema.parse(await replayedLegacyV5Req.json()).data.requests[0]!
    expect(replayedLegacyV5Data.surgeryType).toBe('elective')
    expect(replayedLegacyV5Data.standbyAdHocPci).toBe(true)
    expect(replayedLegacyV5Data.preopOrderPolicy).toBe('continue-active')
    const conflictLegacyV5Req = await s.request(s.doctor, `${s.path}/surgeries/request`, {
      ...legacyV5RequestBody,
      reason: '篡改旧版 v5 回执理由',
    }, legacyV5RequestKey)
    expect(conflictLegacyV5Req.status).toBe(409)
    expect(apiErrorSchema.parse(await conflictLegacyV5Req.json()).error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    expect((await s.request(s.doctor, `${s.path}/surgeries/request`, legacyV5RequestBody)).status).toBe(400)

    const legacyLookup = await s.request(s.doctor, `/api/his/v1/command-receipts?operationId=inpatient.surgery.confirm-consent&idempotencyKey=${legacyReceiptKey}`)
    expect(legacyLookup.status).toBe(200)
    const parsedLookup = commandReceiptLookupSchema.parse(await legacyLookup.json())
    expect(parsedLookup.status).toBe('completed')
    expect(inpatientSurgeryResponseSchema.parse(parsedLookup.response).data.requests[0]!.consentConfirmation?.note).toContain('旧版持久回执')

    const resumedConsent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, {
      requestId: created.id,
      expectedRequestVersion: created.version,
      expectedDiagnosisRevision: 0,
      signerRole: 'patient',
      signerName: s.patient.name,
      patientChoice: 'agree',
      note: '升级后在途申请续签结构化同意书',
    })
    expect(resumedConsent.status, await resumedConsent.clone().text()).toBe(200)
    const resumedRow = inpatientSurgeryResponseSchema.parse(await resumedConsent.json()).data.requests[0]!
    expect(resumedRow.surgeryType).toBeUndefined()
    expect(resumedRow.consentConfirmation?.document?.surgeryNotice).toMatchObject({
      surgeryType: null,
      locationName: null,
      anesthesiaMethod: null,
      surgeonName: null,
      assistantName: null,
    })
    expect(resumedRow.consentConfirmation?.document?.renderedText).toContain('手术类型：未记录')
    expect(resumedRow.consentConfirmation?.document?.renderedText).toContain('手术执行地点：未记录')
    expect(resumedRow.consentConfirmation?.document?.renderedText).toContain('主刀医师：未记录')
  })

})

async function readySurgery(s: Awaited<ReturnType<typeof setup>>, complete = true) {
  const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: s.admission.versionId,
    procedureId: 'hospital-surgery-4', catalogVersion: 1, surgeryType: 'elective', locationId: 'location-operating-center',
    surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'general', preopOrderPolicy: 'continue-active',
    plannedFor: '2026-08-25T01:00:00.000Z', reason: '合成手术测试' })
  expect(requested.status).toBe(200)
  const requestedBody = await requested.json()
  let state = requestedBody.data
  const id = requestedBody.effects[0].reference.split('/')[1]
  const checked = await s.request(s.nurse, `${s.path}/surgeries/check-preop`, { requestId: id, expectedRequestVersion: 1, note: '已核对检查' })
  expect(checked.status).toBe(200)
  const consent = await s.request(s.doctor, `${s.path}/surgeries/confirm-consent`, { requestId: id, expectedRequestVersion: 2, expectedDiagnosisRevision: 0,
    signerRole: 'patient', signerName: s.patient.name, patientChoice: 'agree', note: '确认同意已签署' })
  expect(consent.status).toBe(200)
  state = (await consent.json()).data
  if (complete) {
    const executed = await s.request(s.doctor, `${s.path}/surgeries/execute`, { requestId: id, expectedRequestVersion: 3,
      procedureId: 'hospital-surgery-4', catalogVersion: 1, materials: [], note: '合成实际实施' })
    expect(executed.status).toBe(200)
    state = (await executed.json()).data
  }
  return state
}

async function surgeryWithDistinctReservationSnapshots(quantity = 5) {
  const s = await setup(), prepared = await readySurgery(s, false), request = prepared.requests[0]
  const reserved = await s.request(s.doctor, `${s.path}/material-reservations`, { encounterVersion: prepared.encounterVersion,
    requestId: request.id, materialId: 'hospital-material-stent', catalogVersion: 1, quantity, reason: '合成分次消耗预留' })
  expect(reserved.status).toBe(200)
  let reservation = inpatientMaterialReservationListSchema.parse((await reserved.json()).data).reservations[0]!
  let state = inpatientSurgeryResponseSchema.parse(await (await s.request(s.doctor, `${s.path}/surgeries/start`, {
    requestId: request.id, expectedRequestVersion: request.version, procedureId: 'hospital-surgery-4', catalogVersion: 1, note: '合成分次使用开始',
  })).json()).data
  for (const used of [1, 2]) {
    if (used === 2) s.runtime.database.driver.exec("UPDATE inpatient_surgery_catalog SET snapshot_json=json_set(snapshot_json,'$.display','合成支架目录新显示名') WHERE item_id='hospital-material-stent'")
    const response = await s.request(s.doctor, `${s.path}/surgeries/record-material`, { requestId: request.id,
      expectedRequestVersion: state.requests[0]!.version, executionId: state.inProgress[0]!.id, note: '合成各时点逐笔使用',
      material: { materialId: reservation.materialId, catalogVersion: 1, quantity: used,
        reservationId: reservation.id, expectedReservationVersion: reservation.version } })
    expect(response.status).toBe(200)
    state = inpatientSurgeryResponseSchema.parse(await response.json()).data
    reservation = inpatientMaterialReservationListSchema.parse(await (await s.request(s.doctor, `${s.path}/material-reservations`)).json()).reservations[0]!
  }
  expect(state.inProgress[0]!.materials.map(use => use.quantity)).toEqual([1, 2])
  expect(state.inProgress[0]!.materials[0]!.item.display).not.toBe(state.inProgress[0]!.materials[1]!.item.display)
  return { s, state, reservation }
}
