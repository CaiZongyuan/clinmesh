import { syntheticDrgSource, syntheticDrgIdentity } from './fixtures/drg-synthetic-program.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { fhirBundleSchema } from '@clinmesh/contracts/fhir'
import { inpatientDrgPayerReviewPreviewSchema } from '@clinmesh/contracts/inpatient-drg-payer'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { prepareDrgRulesPackage } from '../src/infrastructure/reference-data/drg-rules-prepare.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import { syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot } from '../src/modules/hospital-catalog/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-drg-payer-'))
  cleanups.push(async () => { await rm(directory, { recursive: true, force: true }) })
  const password = `Test-${randomUUID()}-Aa1!`
  const referenceDatabasePath = join(directory, 'reference.sqlite')
  const artifact = JSON.stringify({ schemaVersion: '1', concepts: [{ id: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09', domain: 'diagnosis',
        system: 'urn:clinmesh:reference:nhsa-diagnosis', version: '2022', code: 'I10.x09', display: '合成真实目录高血压', status: 'active', sourceLocator: 'cn-health:nhc-icd10-clinical@2022.r4:diagnosis:12457' }],
      medicationProducts: syntheticNhsaMedicationProductSnapshot, services: syntheticNhcMedicalServiceSnapshot, valueSetEntries: syntheticWstValueSetSnapshot })
  await writeFile(join(directory, 'reference.json'), artifact)
  await writeFile(join(directory, 'release.json'), JSON.stringify({ releaseId: 'synthetic-clinical-2022', schemaVersion: '1', createdAt: '2026-08-28T00:00:00.000Z',
    sources: [{ sourceId: 'synthetic-clinical', artifactPath: 'reference.json', acquisitionMethod: 'generated', checksum: createHash('sha256').update(artifact).digest('hex'), licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-28T00:00:00.000Z', sourceUrl: 'https://example.test/clinical', upstreamVersion: '2022' }] }))
  await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
  await runReferenceDatabaseCli(['import', '--database', referenceDatabasePath, '--manifest', join(directory, 'release.json')])
  const base: CreateClinMeshRuntimeOptions = { authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'hospital.sqlite'),
    referenceDatabasePath, activeReferenceReleaseId: 'synthetic-clinical-2022', demoPassword: password,
    migrationMode: 'apply', trustedOrigins: ['http://localhost'] }
  const groups = [
    { level: 'MDC', code: 'MDCR', name: '合成循环系统疾病', parentCode: null },
    { level: 'ADRG', code: 'RA1', name: '合成高血压组', parentCode: 'MDCR' },
    { level: 'DRG', code: 'RA15', name: '合成高血压组，不伴合并症或并发症', parentCode: 'RA1' },
    { level: 'ADRG', code: 'RA2', name: '合成PCI介入组', parentCode: 'MDCR' },
    { level: 'DRG', code: 'RA25', name: '合成PCI介入组，不伴合并症或并发症', parentCode: 'RA2' },
  ]
  const jsText = syntheticDrgSource('I10.x09', 'RA15', '00.6600')
  const drgRulesDirectory = join(directory, 'drg-rules')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(drgRulesDirectory, { recursive: true })
  const files = prepareDrgRulesPackage({ groups, jsText, complicationTables: { CC: {}, MCC: {}, CCE: {} },
    input: syntheticDrgIdentity(jsText, groups, { CC: {}, MCC: {}, CCE: {} }),
    releaseId: 'chs-drg-payer-test', sourceVersion: 'CHS-DRG-3.0-payer-test' })
  for (const [name, content] of Object.entries(files)) await writeFile(join(drgRulesDirectory, name), content, 'utf8')
  const runtime = await createClinMeshRuntime({ ...base, drgRulesDirectory })
  cleanups.push(async () => { await runtime.close() })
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
  const registrar = await login('registrar'), doctor = await login('inpatient-doctor'), nurse = await login('ward-nurse'),
    cashier = await login('cashier'), insurance = await login('medical-insurance')
  const created = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: { cookie: registrar, origin: 'http://localhost',
      'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ expectedVersions: {}, input: {
        name: '合成核定患者', gender: 'male', birthDate: '1958-07-02', identifier: `SYN-${randomUUID()}`
      } }) })
  const patient = (await created.json()).data.patient
  const registered = await (await request(registrar, '/api/his/v1/inpatient/admissions', { expectedEpoch: 'epoch-1', patientId: patient.id,
    patientVersion: patient.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000 })).json()
  const admission = (await (await request(nurse, `/api/his/v1/inpatient/admissions/${registered.data.admission.id}/receive`, {
    encounterVersion: registered.data.admission.versionId, bedId: 'bed-general-1'
  })).json()).data.admission
  const path = `/api/his/v1/inpatient/admissions/${admission.id}`
  const catalog = await (await request(doctor, '/api/his/v1/inpatient/surgery-catalog')).json()
  return { runtime, request, login, admission, doctor, nurse, cashier, insurance, registrar, path, catalog }
}

async function confirmPrimary(s: Awaited<ReturnType<typeof setup>>) {
  const clinical = await (await s.request(s.doctor, `${s.path}/clinical`)).json()
  return s.request(s.doctor, `${s.path}/diagnoses/confirm`, { encounterVersion: clinical.encounterVersion, expectedRevision: clinical.diagnosis.revision,
    entries: [{ catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09', role: 'primary', admissionCondition: '1', note: '核定验证诊断' }] })
}

const pciDischargeOverride = {
  acknowledgedAlerts: ['DISCHARGE_ANTIPLATELET_MISSING', 'DISCHARGE_STATIN_MISSING'] as const,
  note: '合成医保办核定验证无二级预防长期医嘱',
  reasonCode: 'documented-contraindication' as const,
}

/** 出科到可归档：签离→出科→结算→清床；首页提交、审核与归档由用例按主操作需求自行衔接。 */
async function finish(s: Awaited<ReturnType<typeof setup>>, withPciOverride = false) {
  const admission = (await (await s.request(s.doctor, s.path)).json()).admission
  const issued = await (await s.request(s.doctor, `${s.path}/discharge/issue`, { encounterVersion: admission.versionId, reason: '治疗完成', ...(withPciOverride ? { clinicalOverride: pciDischargeOverride } : {}) })).json()
  expect((await s.request(s.nurse, `${s.path}/discharge/depart`, { encounterVersion: issued.data.admission.versionId, reason: '已核对', departureMethod: 'home' })).status).toBe(200)
  const p = await (await s.request(s.cashier, `${s.path}/discharge/preview`)).json()
  const settled = await (await s.request(s.cashier, `${s.path}/discharge/settle`, { encounterVersion: p.encounterVersion, fingerprint: p.fingerprint,
    expectedChargesFen: p.chargesFen, expectedBalanceFen: p.balanceFen })).json()
  expect((await s.request(s.nurse, `${s.path}/discharge/clear`, { encounterVersion: settled.data.encounterVersion, reason: '床单位已清洁' })).status).toBe(200)
}

/** 提交首页并经病案审核通过后归档，返回归档时的来源哈希。 */
async function submitReviewArchive(s: Awaited<ReturnType<typeof setup>>, mainProcedureExecutionId: string | null, withPciOverride = false) {
  const coder = await s.login('medical-records')
  const submitted = await (await s.request(s.doctor, `${s.path}/record`)).json()
  expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: submitted.revision?.revision ?? 0,
    expectedSourcesHash: submitted.sourcesHash, mainProcedureExecutionId, ...(withPciOverride ? { clinicalOverride: pciDischargeOverride } : {}) })).status).toBe(200)
  const reviewed = await (await s.request(s.doctor, `${s.path}/record`)).json()
  expect((await s.request(coder, `${s.path}/record/review`, { expectedRevision: 1, expectedSourcesHash: reviewed.sourcesHash,
    outcome: 'approved', reason: '合成编码审核通过' })).status).toBe(200)
  const current = await (await s.request(s.doctor, `${s.path}/record`)).json()
  expect((await s.request(coder, `${s.path}/record/archive`, { expectedRevision: 1, expectedSourcesHash: current.sourcesHash })).status).toBe(200)
  return { sourcesHash: current.sourcesHash }
}

describe('住院 DRG 医保办模拟核定公共 HTTP', () => {
  it('核定先展示服务端金额预览，过期审阅被拒绝且原键重试仅留一份核定', async () => {
    const s = await setup()
    expect((await confirmPrimary(s)).status).toBe(200)
    await finish(s)
    await submitReviewArchive(s, null)
    const response = await s.request(s.insurance, `${s.path}/drg/payer-review-preview`)
    expect(response.status).toBe(200)
    const preview = inpatientDrgPayerReviewPreviewSchema.parse(await response.json())
    expect(preview).toMatchObject({ admissionId: s.admission.id, drgCode: 'RA15', simulatedPaymentFen: 300_000 })
    const frozen = await (await s.request(s.insurance, `${s.path}/drg/pregroup`)).json()
    expect(frozen.paymentEstimate).toMatchObject({ parameterVersion: '2026-demo-3', drgCode: 'RA15', referenceFen: 300_000 })
    expect(preview).toMatchObject({ paymentEstimate: frozen.paymentEstimate, estimateDifferenceFen: 0,
      caseSummary: { recordRevision: 1, rulesId: 'chs-drg-payer-test',
        groupingInput: { gender: 'male', diagnoses: [{ code: 'I10.x09', role: 'main' }], operations: [] },
        diagnoses: [{ role: 'primary', coding: { code: 'I10.x09', releaseId: 'synthetic-clinical-2022' } }], operations: [] } })
    expect(preview.caseSummary).not.toHaveProperty('patient')
    expect((await s.request(s.doctor, `${s.path}/drg/payer-review-preview`)).status).toBe(403)
    const audits = fhirBundleSchema.parse(await (await s.request(await s.login('admin'), '/fhir/R5/AuditEvent?_count=100')).json())
    const auditSchema = z.object({ code: z.object({ text: z.string() }), action: z.string(), outcome: z.object({ code: z.object({ code: z.string() }) }) })
    expect(audits.entry?.map(entry => auditSchema.parse(entry.resource))).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: { text: 'inpatient.drg.payer.review.preview' }, action: 'R', outcome: { code: { code: '0' } } }),
      expect.objectContaining({ code: { text: 'inpatient.drg.payer.review.preview' }, action: 'R', outcome: { code: { code: '8' } } }),
    ]))
    const stale = await s.request(s.insurance, `${s.path}/drg/payer-review`, {
      encounterVersion: preview.encounterVersion, expectedFingerprint: '0'.repeat(64), reason: '过期预览验证',
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()).error.code).toBe('INPATIENT_DRG_PAYER_PREVIEW_STALE')
    expect((await (await s.request(s.insurance, `${s.path}/drg/payer-reviews`)).json()).reviews).toEqual([])
    const input = { encounterVersion: preview.encounterVersion, expectedFingerprint: preview.fingerprint, reason: '已核对服务端预览' }
    const key = randomUUID()
    const confirmed = await s.request(s.insurance, `${s.path}/drg/payer-review`, input, key)
    expect(confirmed.status).toBe(200)
    const receipt = await confirmed.json()
    expect(await (await s.request(s.insurance, `${s.path}/drg/payer-review`, input, key)).json()).toEqual(receipt)
    expect(receipt.data.reviews).toHaveLength(1)
    expect(receipt.data.reviews[0]).toMatchObject({ simulatedPaymentFen: preview.simulatedPaymentFen,
      hospitalChargesFen: preview.hospitalChargesFen, differenceFen: preview.differenceFen,
      paymentEstimate: frozen.paymentEstimate, estimateDifferenceFen: 0, note: preview.note })
    // 历史参数身份或版本已不在当前部署中时，不借用其他参数的说明，也不重算原金额。
    for (const [parameterSetId, parameterVersion] of [
      ['historical-synthetic-payment', preview.parameterVersion],
      [preview.parameterSetId, 'historical-version'],
    ]) {
      s.runtime.database.driver.prepare('UPDATE inpatient_drg_payer_review SET parameter_set_id=?,parameter_version=? WHERE review_id=?')
        .run(parameterSetId, parameterVersion, receipt.data.reviews[0].id)
      const historical = await (await s.request(s.insurance, `${s.path}/drg/payer-reviews`)).json()
      expect(historical.reviews[0]).toMatchObject({ parameterSetId, parameterVersion,
        simulatedPaymentFen: preview.simulatedPaymentFen, hospitalChargesFen: preview.hospitalChargesFen, differenceFen: preview.differenceFen })
      expect(historical.reviews[0].note).toContain('历史版本的合成支付参数说明不可用')
    }
  })

  it('医保办按合成参数核定归档病例，差异与依据可追溯，越岗读写被拒绝', async () => {
    const s = await setup()
    expect((await confirmPrimary(s)).status).toBe(200)
    await finish(s)
    const version = (await (await s.request(s.doctor, s.path)).json()).admission.versionId
    // 未归档病例不能模拟核定。
    expect((await s.request(s.insurance, `${s.path}/drg/payer-review`, { encounterVersion: version, expectedFingerprint: '0'.repeat(64), reason: '未归档验证' })).status).toBe(409)
    expect((await s.request(s.insurance, `${s.path}/record`)).status).toBe(403)
    expect((await s.request(s.insurance, `${s.path}/drg/pregroup`)).status).toBe(409)
    const { sourcesHash } = await submitReviewArchive(s, null)
    expect((await s.request(s.insurance, `${s.path}/record`)).status).toBe(403)
    expect((await s.request(s.insurance, `${s.path}/drg/pregroup`)).status).toBe(200)
    const preview = await (await s.request(s.insurance, `${s.path}/drg/payer-review-preview`)).json()
    // 越岗边界：医生与收费员不能发起核定，医生不能读取复核记录。
    expect((await s.request(s.doctor, `${s.path}/drg/payer-review`, { encounterVersion: version, expectedFingerprint: preview.fingerprint, reason: '越岗验证' })).status).toBe(403)
    expect((await s.request(s.cashier, `${s.path}/drg/payer-review`, { encounterVersion: version, expectedFingerprint: preview.fingerprint, reason: '越岗验证' })).status).toBe(403)
    const reviewed = await (await s.request(s.insurance, `${s.path}/drg/payer-review`, { encounterVersion: version, expectedFingerprint: preview.fingerprint, reason: '合成医保办复核' })).json()
    const archived = await (await s.request(s.doctor, `${s.path}/record`)).json()
    const chargesFen = archived.archive.snapshot.fees.chargesFen
    // 合成参数：基础费率 500000 分 × RA15 权重 6000bp = 300000 分。
    expect(reviewed.data.reviews).toEqual([expect.objectContaining({
      admissionId: s.admission.id, archiveSourcesHash: sourcesHash, recordRevision: 1,
      frozenRulesId: 'chs-drg-payer-test', frozenRulesVersion: 'CHS-DRG-3.0-payer-test',
      drgCode: 'RA15', simulatedPaymentFen: 300_000, hospitalChargesFen: chargesFen,
      differenceFen: 300_000 - chargesFen, reason: '合成医保办复核' })])
    expect(reviewed.data.reviews[0]!.note).toContain('合成支付参数')
    expect(reviewed.data.reviews[0]!.frozenResultHash).toMatch(/^[a-f0-9]{64}$/)
    // 冻结分组回看：医保办读取预分组获得归档冻结结果。
    expect((await (await s.request(s.insurance, `${s.path}/drg/pregroup`)).json())).toMatchObject({ frozen: true,
      result: { status: 'grouped', drgCode: 'RA15' } })
    // 追加复核保留原记录，病案可读，医生越岗读取被拒。
    expect((await s.request(s.insurance, `${s.path}/drg/payer-review`, { encounterVersion: version, expectedFingerprint: preview.fingerprint, reason: '第二次复核' })).status).toBe(200)
    const list = await (await s.request(s.insurance, `${s.path}/drg/payer-reviews`)).json()
    expect(list.reviews.map((row: { reason: string }) => row.reason)).toEqual(['合成医保办复核', '第二次复核'])
    expect((await (await s.request(await s.login('medical-records'), `${s.path}/drg/payer-reviews`)).status)).toBe(200)
    expect((await s.request(s.doctor, `${s.path}/drg/payer-reviews`)).status).toBe(403)
    expect((await s.request(s.cashier, `${s.path}/drg/payer-reviews`)).status).toBe(403)
    // 医保办不取得临床写入与患者收退款权限。
    expect((await s.request(s.insurance, `${s.path}/orders/issue`, { encounterVersion: '1', duration: 'temporary',
      selection: { kind: 'medication', catalogItemId: 'medication-amlodipine', catalogVersion: 1, doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', doseQuantity: 1 } })).status).toBe(403)
  })

  it('冻结分组未确定病组或参数未覆盖时按缺口报告，不落核定记录', async () => {
    const s = await setup()
    expect((await confirmPrimary(s)).status).toBe(200)
    const procedure = s.catalog.procedures[0]
    const current = (await (await s.request(s.doctor, s.path)).json()).admission
    const request = (await (await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: current.versionId,
      procedureId: procedure.id, catalogVersion: procedure.version, surgeryType: 'elective', locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
      plannedFor: '2026-08-24T15:00:00+08:00', reason: '合成PCI核定' })).json()).data.requests[0]
    for (const [cookie, action] of [[s.nurse, 'check-preop'], [s.doctor, 'confirm-consent']] as const) {
      const version = (await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).requests[0].version
      expect((await s.request(cookie, `${s.path}/surgeries/${action}`, {
        requestId: request.id, expectedRequestVersion: version,
        ...(action === 'confirm-consent' ? { expectedDiagnosisRevision: 1, signerRole: 'patient', signerName: current.patientName, patientChoice: 'agree' } : {}),
        note: '合成准备完成',
      })).status).toBe(200)
    }
    expect((await s.request(s.doctor, `${s.path}/surgeries/execute`, { requestId: request.id,
      expectedRequestVersion: (await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).requests[0].version,
      procedureId: procedure.id, catalogVersion: procedure.version, note: '合成实际实施完成', materials: [] })).status).toBe(200)
    const execution = (await (await s.request(s.doctor, `${s.path}/surgeries`)).json()).executions[0]
    await finish(s, true)
    await submitReviewArchive(s, execution.id, true)
    const missingVersion = (await (await s.request(s.doctor, s.path)).json()).admission.versionId
    // RA25 不在合成参数覆盖范围：核定按参数缺口明确报告，不产生记录。
    const missing = await s.request(s.insurance, `${s.path}/drg/payer-review`, { encounterVersion: missingVersion, expectedFingerprint: '0'.repeat(64), reason: '参数缺口验证' })
    expect(missing.status).toBe(409)
    expect((await missing.json()).error.code).toBe('DRG_PAYMENT_PARAMETER_MISSING')
    expect((await (await s.request(s.insurance, `${s.path}/drg/payer-reviews`)).json()).reviews).toEqual([])
  })
})
