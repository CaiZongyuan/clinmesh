import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { insurancePreviewResponseSchema, insuranceResponseSchema } from '@clinmesh/contracts/insurance'
import { inpatientChargesSchema, inpatientFullCatalogSchema, inpatientFullClinicalResponseSchema, inpatientFullClinicalSchema, inpatientPharmacyListSchema } from '@clinmesh/contracts/inpatient-clinical'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { inpatientRecordSchema, inpatientRecordResponseSchema } from '@clinmesh/contracts/inpatient-record'
import { referenceDataReleaseListSchema, referenceDiagnosisCatalogSearchSchema } from '@clinmesh/contracts/reference-data'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { inpatientReferralListSchema } from '@clinmesh/contracts/inpatient'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { canonicalStateHash } from '../src/infrastructure/sqlite/database.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import { syntheticNhsaMedicationProductSnapshot, CONCEPT_MAPPING_PORT } from '../src/modules/hospital-catalog/index.ts'
import { readDiseasePackDirectory } from '../src/modules/clinical-evidence/index.ts'
import { adminDiseasePackEnablementResponseSchema, adminDiseasePackInstallResponseSchema } from '@clinmesh/contracts/disease-pack'
import { approveHospitalConceptMappingsResponseSchema, proposeHospitalConceptMappingsResponseSchema } from '@clinmesh/contracts/concept-vocabulary'
import { fixtureDiseasePackArtifact, packInstallInput } from './fixtures/disease-pack-install.ts'
import { syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot } from '../src/modules/hospital-catalog/index.ts'
import { inpatientDischargeResponseSchema, inpatientSettlementResponseSchema, inpatientSettlementPreviewSchema, inpatientDischargeEventsSchema } from '@clinmesh/contracts/inpatient-discharge'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0))
  await cleanup(); })
async function createReferenceFixture(directory: string, referenceDatabasePath: string) {
  const artifact = JSON.stringify({ schemaVersion: '1', concepts: [{ id: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09', domain: 'diagnosis',
        system: 'urn:clinmesh:reference:nhsa-diagnosis', version: '2022', code: 'I10.x09', display: '合成真实目录高血压', status: 'active', sourceLocator: 'cn-health:nhc-icd10-clinical@2022.r4:diagnosis:12457' }],
    medicationProducts: syntheticNhsaMedicationProductSnapshot, services: syntheticNhcMedicalServiceSnapshot, valueSetEntries: syntheticWstValueSetSnapshot })
  await writeFile(join(directory, 'reference.json'), artifact)
  await writeFile(join(directory, 'release.json'), JSON.stringify({ releaseId: 'synthetic-clinical-2022', schemaVersion: '1', createdAt: '2026-08-28T00:00:00.000Z',
    sources: [{ sourceId: 'synthetic-clinical', artifactPath: 'reference.json', acquisitionMethod: 'generated', checksum: createHash('sha256').update(artifact).digest('hex'), licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-28T00:00:00.000Z', sourceUrl: 'https://example.test/clinical', upstreamVersion: '2022' }] }))
  await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
  await runReferenceDatabaseCli(['import', '--database', referenceDatabasePath, '--manifest', join(directory, 'release.json')])
}
async function setup(depositFen = 100000, withReference = false, isDevelopmentMode?: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-discharge-'))
  const password = `Test-${randomUUID()}-Aa1!`
  const referenceDatabasePath = join(directory, 'reference.sqlite')
  if (withReference) await createReferenceFixture(directory, referenceDatabasePath)
  const options: CreateClinMeshRuntimeOptions = { ...(isDevelopmentMode === undefined ? {} : { isDevelopmentMode }), authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'hospital.sqlite'), ...(withReference ? { referenceDatabasePath, activeReferenceReleaseId: 'synthetic-clinical-2022' } : {}), demoPassword: password,
    migrationMode: 'apply', trustedOrigins: ['http://localhost'] }
  let runtime = await createClinMeshRuntime(options)
  cleanups.push(async () => { await runtime.close(); await rm(directory, { recursive: true }); })
  async function login(name: string) {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }) })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';', 1)[0]!
  }
  async function request(cookie: string, path: string, input?: unknown, key: string = randomUUID()) {
    const response = await runtime.app.request(path, { method: input === undefined ? 'GET' : 'POST', headers: { cookie, origin: 'http://localhost',
        'content-type': 'application/json', 'idempotency-key': key }, ...(input === undefined ? {} : { body: JSON.stringify({ input }) }) })
    if (response.ok && path.includes('/discharge')) {
      const schema = path.endsWith('/preview') ? inpatientSettlementPreviewSchema : path.endsWith('/settle') ? inpatientSettlementResponseSchema
        : path.endsWith('/discharge') ? inpatientDischargeEventsSchema : inpatientDischargeResponseSchema
      schema.parse(await response.clone().json())
    }
    return response
  }
  const registrar = await login('registrar'), doctor = await login('inpatient-doctor'), nurse = await login('ward-nurse'), cashier = await login('cashier')
  const created = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: { cookie: registrar, origin: 'http://localhost',
      'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ expectedVersions: {}, input: {
        name: '合成出院患者', gender: 'female', birthDate: '1980-01-01', identifier: `SYN-${randomUUID()}`
      } }) })
  const patient = (await created.json()).data.patient
  const registered = (await (await request(registrar, '/api/his/v1/inpatient/admissions', { expectedEpoch: 'epoch-1', patientId: patient.id,
    patientVersion: patient.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen })).json()).data.admission
  const admission = (await (await request(nurse, `/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
    encounterVersion: registered.versionId, bedId: 'bed-general-1'
  })).json()).data.admission
  async function reopen(overrides: Partial<CreateClinMeshRuntimeOptions>) {
    await runtime.close()
    runtime = await createClinMeshRuntime({ ...options, ...overrides })
    return runtime
  }
  return { runtime, options, reopen, request, login, patient, admission, doctor, nurse, cashier, registrar, path: `/api/his/v1/inpatient/admissions/${admission.id}` }
}
describe('住院病案首页公共 HTTP', () => {
  it.each(['record-diagnosis-pack', 'coronary-cad'] as const)('启用 %s 的精确版本诊断概念支持病案审核，停用后不再授权编码', async packId => {
    const s = await setup()
    const admin = await s.login('admin'), coder = await s.login('medical-records')
    await finish(s)
    const catalogResponse = await s.request(s.doctor, '/api/his/v1/inpatient/clinical-catalog')
    expect(catalogResponse.status).toBe(200)
    const catalog = inpatientFullCatalogSchema.parse(await catalogResponse.json())
    const clinical = inpatientFullClinicalSchema.parse(await (await s.request(s.doctor, `${s.path}/clinical`)).json())
    const confirmed = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, { encounterVersion: clinical.encounterVersion,
      expectedRevision: clinical.diagnosis.revision, entries: [{ catalogItemId: catalog.diagnoses[0]!.id, role: 'primary', admissionCondition: '1' }] })
    expect(confirmed.status, await confirmed.clone().text()).toBe(200)
    inpatientFullClinicalResponseSchema.parse(await confirmed.json())
    const draft = inpatientRecordSchema.parse(await (await s.request(s.doctor, `${s.path}/record`)).json())
    const coding = draft.snapshot.clinical.diagnosis.entries[0]!.coding
    const manifest = readDiseasePackDirectory(new URL('../disease-packs/familial-hypercholesterolemia', import.meta.url).pathname).manifest
    const artifact = fixtureDiseasePackArtifact({
      manifest: { ...manifest, id: packId, version: '2099.0.0', operators: [], platformVersionRange: '>=0.0.0',
        terminologyDependencies: [], referenceDataDependencies: [], status: 'draft', titleZh: '合成诊断校验包', titleEn: 'Synthetic Diagnosis Validation' },
      conceptVocabulary: { version: '2099.0.0', mappings: [], nodes: [{ code: 'record-pack-diagnosis', displayZh: '合成病案诊断概念',
        domain: 'diagnosis', layer: 'disease-pack', packId, parentCode: 'coronary-artery-disease', synonyms: [] }] },
      triggers: [{ id: 'record-diagnosis-trigger', condition: { kind: 'fact', category: 'diagnosis', itemCodes: [coding.code], presence: 'present', requireEligible: true } }],
      examSuite: { passThreshold: 1, cases: [{ caseId: 'record-diagnosis-case', titleZh: '合成编码触发', expectedActive: true,
        facts: [{ category: 'diagnosis', code: coding.code, display: '合成病案诊断' }] }] },
      recognitionCard: { id: 'record-diagnosis-card', titleZh: '合成诊断', summaryZh: '合成诊断识别', escalationGuidanceZh: '合成诊断校验' },
      toolPolicy: { allowedTools: [], forbiddenActions: [] },
    })
    const actor = (await s.runtime.identity.resolveSessionContext(new Headers({ cookie: coder }))).actor
    const headers = { cookie: admin, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' }
    const installed = await s.runtime.app.request('/api/his/v1/admin/disease-packs/install', { method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() }, body: JSON.stringify(await packInstallInput(artifact)) })
    expect(installed.status, await installed.clone().text()).toBe(200)
    expect(adminDiseasePackInstallResponseSchema.parse(await installed.json()).version.examResult.passed).toBe(true)
    const scope = packId === 'coronary-cad' ? { kind: 'department', departmentCode: 'medicine' } : { kind: 'hospital' }
    const enabled = await s.runtime.app.request(`/api/his/v1/admin/disease-packs/${packId}/enable`, { method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() }, body: JSON.stringify({ scope, packVersion: '2099.0.0', expectedRevision: 0 }) })
    expect(enabled.status, await enabled.clone().text()).toBe(200)
    expect(adminDiseasePackEnablementResponseSchema.parse(await enabled.json()).enablement.packVersion).toBe('2099.0.0')
    const proposed = await s.request(s.doctor, '/api/his/v1/catalogs/concept-mappings/proposals', { items: [{ domain: 'diagnosis',
      sourceCode: coding.code, sourceSystem: coding.system, sourceDisplay: coding.display, targetConceptCode: 'record-pack-diagnosis',
      relation: 'exact', mappingVersion: '1.0.0', effectiveDate: '2026-08-24' }] })
    expect(proposed.status, await proposed.clone().text()).toBe(200)
    const mapping = proposeHospitalConceptMappingsResponseSchema.parse(await proposed.json()).data.items[0]!
    const approved = await s.request(admin, '/api/his/v1/catalogs/concept-mappings/actions/approve', { mappingIds: [mapping.mappingId] })
    expect(approved.status, await approved.clone().text()).toBe(200)
    approveHospitalConceptMappingsResponseSchema.parse(await approved.json())
    const mappings = s.runtime.moduleHost.ports.resolve(CONCEPT_MAPPING_PORT)
    const lookup = { asOfDate: '2026-08-24', sourceCode: coding.code, sourceSystem: coding.system,
      subject: { kind: 'inpatient' as const, id: s.admission.id } }
    const selectedMapping = mappings.hasApprovedExactDiagnosisMapping(actor, lookup)
    const submitted = await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })
    expect(submitted.status, await submitted.clone().text()).toBe(200)
    inpatientRecordResponseSchema.parse(await submitted.json())
    const reviewInput = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    const reviewed = await s.request(coder, `${s.path}/record/review`, { ...reviewInput, outcome: 'approved' })
    expect(reviewed.status, await reviewed.clone().text()).toBe(200)
    expect(inpatientRecordResponseSchema.parse(await reviewed.json()).data.reviews[0]!.outcome).toBe('approved')
    expect(selectedMapping).toBe(true)
    expect(mappings.hasApprovedExactDiagnosisMapping(actor, { asOfDate: lookup.asOfDate, sourceCode: coding.code, sourceSystem: coding.system })).toBe(packId !== 'coronary-cad')
    const disabled = await s.runtime.app.request(`/api/his/v1/admin/disease-packs/${packId}/disable`, { method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() }, body: JSON.stringify({ scope, expectedRevision: 1 }) })
    expect(disabled.status).toBe(200)
    adminDiseasePackEnablementResponseSchema.parse(await disabled.json())
    expect(mappings.hasApprovedExactDiagnosisMapping(actor, lookup)).toBe(false)
    const archived = await s.request(coder, `${s.path}/record/archive`, reviewInput)
    expect(archived.status).toBe(409)
    expect(apiErrorSchema.parse(await archived.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')
  }, 60_000)

  it('开发沙箱种子诊断在挂载完整目录重启后仍可审核归档，且新诊断只能选择完整目录', async () => {
    const s = await setup(100000, false, true)
    await finish(s)
    const clinical = inpatientFullClinicalSchema.parse(await (await s.request(s.doctor, `${s.path}/clinical`)).json())
    const confirmed = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, {
      encounterVersion: clinical.encounterVersion, expectedRevision: 0,
      entries: [{ catalogItemId: 'preview-diagnosis:I10', role: 'primary', admissionCondition: '1' }],
    })
    expect(confirmed.status, await confirmed.clone().text()).toBe(200)
    const seedReleaseId = s.runtime.referenceData.current().releaseId
    const seedConcept = s.runtime.referenceData.diagnosisInRelease(seedReleaseId, 'preview-diagnosis:I10')
    expect(seedConcept).toMatchObject({ id: 'preview-diagnosis:I10', code: 'I10' })
    const draft = inpatientRecordSchema.parse(await (await s.request(s.doctor, `${s.path}/record`)).json())
    expect(draft.snapshot.clinical.diagnosis.entries[0]!.coding.releaseId).toBe(seedReleaseId)
    expect((await s.request(s.doctor, `${s.path}/record/submit`, {
      expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null,
    })).status).toBe(200)
    await s.runtime.close()

    const directory = join(s.options.databasePath, '..')
    const referenceDatabasePath = join(directory, 'reference.sqlite')
    await createReferenceFixture(directory, referenceDatabasePath)
    const reopened = await s.reopen({ referenceDatabasePath, activeReferenceReleaseId: 'synthetic-clinical-2022' })
    s.runtime = reopened
    expect(reopened.referenceData.current().releaseId).toBe('synthetic-clinical-2022')
    const coder = await s.login('medical-records'), admin = await s.login('admin')
    const mountedReleases = await s.request(admin, '/api/his/v1/reference-data/releases')
    expect(mountedReleases.status).toBe(200)
    expect(referenceDataReleaseListSchema.parse(await mountedReleases.json()).items.map(item => item.releaseId)).not.toContain(seedReleaseId)
    const catalog = await s.request(s.doctor, '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=50')
    expect(catalog.status, await catalog.clone().text()).toBe(200)
    const mountedCatalog = referenceDiagnosisCatalogSearchSchema.parse(await catalog.json())
    expect(mountedCatalog.releaseId).toBe('synthetic-clinical-2022')
    expect(mountedCatalog.items.some(item => item.id.startsWith('preview-diagnosis:'))).toBe(false)
    const capabilities = await s.request(admin, '/api/assembly/v1/capabilities')
    expect(capabilities.status).toBe(200)
    expect(capabilityMatrixResponseSchema.parse(await capabilities.json()).referenceDataLevel).toBe('full')
    const mountedClinical = inpatientFullClinicalSchema.parse(await (await s.request(s.doctor, `${s.path}/clinical`)).json())
    const rejected = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, {
      encounterVersion: mountedClinical.encounterVersion, expectedRevision: mountedClinical.diagnosis.revision,
      entries: [{ catalogItemId: 'preview-diagnosis:I10', role: 'primary', admissionCondition: '1' }],
    })
    expect(rejected.status).toBe(409)
    expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('CATALOG_CONFLICT')
    const expected = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    const reviewed = await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })
    expect(reviewed.status, await reviewed.clone().text()).toBe(200)
    expect(reopened.referenceData.diagnosisInRelease(seedReleaseId, 'preview-diagnosis:I10')).toEqual(seedConcept)
    expect(reopened.referenceData.diagnosisInRelease('missing-release', 'preview-diagnosis:I10')).toBeUndefined()
    const archived = await s.request(coder, `${s.path}/record/archive`, expected)
    expect(archived.status, await archived.clone().text()).toBe(200)
    expect(inpatientRecordResponseSchema.parse(await archived.json()).data.archive!.snapshot.clinical.diagnosis.entries[0]!.coding).toMatchObject({
      id: 'preview-diagnosis:I10', releaseId: seedReleaseId,
    })
  })
  it('医保基金、个人账户与患者现金共同核对首次冻结账，清床后可归档', async () => {
    const s = await setup(100000, true), coder = await s.login('medical-records')
    expect((await s.request(await s.login('admin'), '/api/sim/v1/scenario-runs/scenario-run-1/actions/advance-time', {
      expectedVirtualTime: '2026-08-24T09:00:00+08:00', targetVirtualTime: '2026-08-27T00:00:00+08:00',
    })).status).toBe(200)
    await finish(s, true)
    expect((await confirm(s)).status).toBe(200)
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect(draft.snapshot.fees.insurance).toMatchObject({ totalFen: 15000, fundFen: 8000, accountFen: 2000, patientFen: 5000 })
    expect(draft.snapshot.fees.transactions.reduce((sum: number, item: { amountFen: number }) => sum + item.amountFen, 0)).toBe(5000)
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    const expected = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(200)
    const archived = await s.request(coder, `${s.path}/record/archive`, expected)
    expect(archived.status).toBe(200)
    expect((await archived.json()).data.archive.snapshot.fees.insurance).toEqual(draft.snapshot.fees.insurance)
  })
  it('旧病区的手术费用、病案归档与原岗位receipt重启后保真，默认病区不能越权读取', async () => {
    const s = await setup(100000, true)
    await addSecondaryInpatientWard(s.runtime)
    const transferred = await s.request(s.doctor, `${s.path}/transfers/request`, { encounterVersion: s.admission.versionId,
      targetWardId: 'ward-surgery', reason: '显式旧双病区测试安排' })
    expect(transferred.status).toBe(200)
    const transfer = (await transferred.json()).data.transfers[0]
    expect((await s.request(s.nurse, `${s.path}/transfers/handover`, { encounterVersion: s.admission.versionId,
      transferId: transfer.id, expectedTransferVersion: transfer.version })).status).toBe(200)
    for (const [cookie, role] of [[s.nurse, 'ward-nurse'], [s.doctor, 'inpatient-doctor']] as const) {
      expect((await s.runtime.app.request('/api/auth/role', { method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ practitionerRoleId: `practitioner-role-${role}-surgery` }) })).status).toBe(200)
    }
    expect((await s.request(s.nurse, `${s.path}/transfers/receive`, { encounterVersion: s.admission.versionId,
      transferId: transfer.id, expectedTransferVersion: transfer.version + 1, bedId: 'bed-surgery-1' })).status).toBe(200)
    s.admission = (await (await s.request(s.doctor, s.path)).json()).admission
    const catalog = await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json(), procedure = catalog.procedures[0]
    const requested = await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: s.admission.versionId,
      procedureId: procedure.id, catalogVersion: procedure.version, surgeryType: 'elective', locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
      plannedFor: '2026-08-24T09:00:00+08:00', reason: '合成旧病区实际手术' })
    expect(requested.status).toBe(200)
    let request = (await requested.json()).data.requests[0]
    for (const [cookie, action] of [[s.doctor, 'confirm-consent'], [s.nurse, 'check-preop']] as const) {
      const prepared = await s.request(cookie, `${s.path}/surgeries/${action}`, {
        requestId: request.id, expectedRequestVersion: request.version,
        ...(action === 'confirm-consent' ? { expectedDiagnosisRevision: 0, signerRole: 'patient', signerName: s.admission.patientName, patientChoice: 'agree' } : {}),
        note: '合成准备完成',
      })
      expect(prepared.status).toBe(200)
      request = (await prepared.json()).data.requests[0]
    }
    const key = randomUUID(), executionInput = { requestId: request.id, expectedRequestVersion: request.version,
      procedureId: procedure.id, catalogVersion: procedure.version, note: '合成实际实施完成', materials: [] }
    const executionResponse = await s.request(s.doctor, `${s.path}/surgeries/execute`, executionInput, key)
    expect(executionResponse.status).toBe(200)
    const executionReceipt = await executionResponse.json(), execution = executionReceipt.data.executions[0]
    const pciDischargeOverride = {
      acknowledgedAlerts: ['DISCHARGE_ANTIPLATELET_MISSING', 'DISCHARGE_STATIN_MISSING'] as const,
      note: '合成旧病区手术费用与病案归档核验',
      reasonCode: 'documented-contraindication' as const,
    }
    await finish(s, false, pciDischargeOverride)
    expect((await confirm(s)).status).toBe(200)
    const record = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: record.sourcesHash, mainProcedureExecutionId: execution.id, clinicalOverride: pciDischargeOverride })).status).toBe(200)
    const coder = await s.login('medical-records'), expected = { expectedRevision: 1, expectedSourcesHash: record.sourcesHash }
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(200)
    expect((await s.request(coder, `${s.path}/record/archive`, expected)).status).toBe(200)
    const wrongScope = await s.login('inpatient-doctor')
    // 原病区在转科后 72 小时交班只读期内可读不可写，越权写操作被拒绝
    const handoffRead = await s.request(wrongScope, s.path)
    expect(handoffRead.status).toBe(200)
    expect((await handoffRead.json()).admission.careTeamAccess).toMatchObject({
      canWrite: false,
      handoffReadonly: true,
    })
    expect((await s.request(wrongScope, `${s.path}/record/submit`, {
      expectedRevision: 1,
      expectedSourcesHash: record.sourcesHash,
      mainProcedureExecutionId: execution.id,
    })).status).toBe(403)
    const stored = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect(stored.archive.snapshot.stay.dischargeWardId).toBe('ward-surgery')
    expect(stored.archive.snapshot.clinical.operations).toHaveLength(1)
    expect(stored.archive.snapshot.fees.chargesFen).toBeGreaterThan(0)
    const before = canonicalStateHash(s.runtime.database)
    await s.runtime.close()
    const reopened = await createClinMeshRuntime(s.options)
    cleanups.unshift(async () => { await reopened.close() })
    expect(canonicalStateHash(reopened.database)).toBe(before)
    expect(await (await reopened.app.request(`${s.path}/record`, { headers: { cookie: s.doctor } })).json()).toEqual(stored)
    const replay = await reopened.app.request(`${s.path}/surgeries/execute`, { method: 'POST', headers: { cookie: s.doctor,
      origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ input: executionInput }) })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(executionReceipt)
    expect(canonicalStateHash(reopened.database)).toBe(before)
    const reopenedHandoffRead = await reopened.app.request(s.path, { headers: { cookie: wrongScope } })
    expect(reopenedHandoffRead.status).toBe(200)
    expect((await reopenedHandoffRead.json()).admission.careTeamAccess).toMatchObject({
      canWrite: false,
      handoffReadonly: true,
    })
    const reopenedWriteDeny = await reopened.app.request(`${s.path}/record/submit`, {
      method: 'POST',
      headers: {
        cookie: wrongScope,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          expectedRevision: 1,
          expectedSourcesHash: record.sourcesHash,
          mainProcedureExecutionId: execution.id,
        },
      }),
    })
    expect(reopenedWriteDeny.status).toBe(403)
  })

  it('主管医生提交独立首页修订，四组事实可追溯且明确本次无实际操作，其他岗位不能提交', async () => {
    const s = await setup()
    const initial = await s.request(s.doctor, `${s.path}/record`)
    expect(initial.status).toBe(200)
    const draft = await initial.json()
    expect(draft.snapshot.patient).toMatchObject({ patientId: s.patient.id, name: '合成出院患者', gender: 'female', birthDate: '1980-01-01', admissionCount: 1 })
    expect(draft.snapshot.stay).toMatchObject({ admissionId: s.admission.id, admittedAt: '2026-08-24T09:00:00+08:00', initialWardId: 'ward-general' })
    expect(draft.snapshot.clinical.operations).toEqual([])
    expect(draft.snapshot.fees).toMatchObject({ chargesFen: 0, depositFen: 100000 })
    const input = { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null }
    for (const cookie of [s.nurse, s.cashier, s.registrar, await s.login('medical-records')])
      expect((await s.request(cookie, `${s.path}/record/submit`, input)).status).toBe(403)
    const submitted = await s.request(s.doctor, `${s.path}/record/submit`, input)
    expect(submitted.status).toBe(200)
    const result = await submitted.json()
    expect(result.data.revision.revision).toBe(1)
    expect(result.data.revision.snapshot.clinical.operations).toEqual([])
    expect(result.data.recordNumber).not.toBe(s.admission.inpatientNumber)
    expect((await (await s.request(s.doctor, s.path)).json()).admission.versionId).toBe(s.admission.versionId)
  })
  it('未审核不能归档；清床后可窄更正正式诊断；旧修订与来源不能用于审核或归档', async () => {
    const s = await setup(100000, true), coder = await s.login('medical-records')
    await finish(s)
    const diagnosis = await confirm(s)
    expect(diagnosis.status).toBe(200)
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    const submitted = await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })
    expect(submitted.status).toBe(200)
    const record = (await submitted.json()).data, expected = { expectedRevision: 1, expectedSourcesHash: record.sourcesHash }
    expect((await s.request(coder, `${s.path}/record/archive`, expected)).status).toBe(409)
    expect((await s.request(s.doctor, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(403)
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(200)
    const changed = await confirm(s, '补充病历依据')
    expect(changed.status).toBe(200)
    expect((await s.request(coder, `${s.path}/record/archive`, expected)).status).toBe(409)
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(409)
    const fresh = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect(fresh.reviewCurrent).toBe(false)
    expect(fresh.sourcesHash).not.toBe(record.sourcesHash)
    expect(fresh.snapshot.fees.chargesFen).toBe(record.snapshot.fees.chargesFen)
    expect((await s.request(s.doctor, `${s.path}/orders/issue`, { encounterVersion: (await changed.json()).data.encounterVersion, duration: 'temporary', selection: { kind: 'service', serviceId: 'hospital-service-diabetes-education', serviceVersion: 1, quantity: 1 } })).status).toBe(409)
  })
  it('归档冻结完整快照、新key禁止更正、原receipt仍重放；共享Patient升级和Scenario完成后归档仍可查', async () => {
    const s = await setup(100000, true), coder = await s.login('medical-records'), pharmacist = await s.login('pharmacist')
    await finish(s)
    const clinical = await (await s.request(s.doctor, `${s.path}/clinical`)).json()
    const diagnosisInput = { encounterVersion: clinical.encounterVersion, expectedRevision: 0, entries: [{ catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09', role: 'primary', admissionCondition: '1', note: '归档前确认' }] }, diagnosisKey = randomUUID()
    const diagnosis = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, diagnosisInput, diagnosisKey)
    expect(diagnosis.status).toBe(200)
    const receipt = await diagnosis.json()
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    const expected = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(200)
    const key = randomUUID(), archive = await s.request(coder, `${s.path}/record/archive`, expected, key)
    expect(archive.status).toBe(200)
    const archived = await archive.json()
    expect(archived.data.archive.snapshot.clinical.operations).toEqual([])
    expect(await (await s.request(coder, `${s.path}/record/archive`, expected, key)).json()).toEqual(archived)
    expect(await (await s.request(s.doctor, `${s.path}/diagnoses/confirm`, diagnosisInput, diagnosisKey)).json()).toEqual(receipt)
    const change = await confirm(s, '归档后禁止新修订')
    expect(change.status).toBe(409)
    expect((await change.json()).error.code).toBe('INPATIENT_RECORD_ARCHIVED')
    await addSecondaryInpatientWard(s.runtime)
    expect((await s.runtime.app.request('/api/auth/role', { method: 'POST', headers: { cookie: s.doctor, origin: 'http://localhost', 'content-type': 'application/json' }, body: JSON.stringify({ practitionerRoleId: 'practitioner-role-inpatient-doctor-surgery' }) })).status).toBe(200)
    const crossScope = await s.request(s.doctor, `${s.path}/diagnoses/confirm`, { ...diagnosisInput, encounterVersion: archived.data.snapshot.fees.encounterVersion, expectedRevision: 1 })
    expect(crossScope.status).toBe(403)
    const session = await (await s.request(coder, '/api/auth/context')).json()
    const repository = new FhirRepository(s.runtime.database), context = { workspaceId: session.actor.workspaceId, epoch: session.actor.epoch }
    const patient = repository.read(context, 'Patient', s.patient.id)
    repository.update(context, { ...patient, name: [{ text: '合成共享患者新姓名' }] }, patient.meta!.versionId!)
    // 等价持久状态fixture：既有最后一次门诊发药会关闭全部已归档的Run；这里不重复搭建门诊闭环。
    s.runtime.database.driver.prepare("UPDATE scenario_run SET status='completed' WHERE scenario_run_id='scenario-run-1'").run()
    const read = await s.request(coder, `${s.path}/record`)
    expect(read.status).toBe(200)
    expect((await read.json()).archive).toEqual(archived.data.archive)
    expect((await s.request(coder, '/api/his/v1/inpatient/admissions')).status).toBe(200)
    expect((await s.request(coder, s.path)).status).toBe(200)
    expect((await s.request(coder, '/api/his/v1/inpatient/catalog')).status).toBe(200)
    expect((await s.request(s.nurse, `${s.path}/record`)).status).toBe(200)
    expect((await s.request(s.nurse, '/api/his/v1/inpatient/transfers/incoming')).status).toBe(200)
    expect((await s.request(s.nurse, '/api/his/v1/inpatient/transfer-catalog')).status).toBe(200)
    const charges = await s.request(s.cashier, `${s.path}/charges`)
    expect.soft(charges.status).toBe(200)
    if (charges.ok) expect(inpatientChargesSchema.parse(await charges.json())).toMatchObject({ admissionId: s.admission.id, financialStatus: 'settled', charges: [], chargesFen: 0 })
    const preview = await s.request(s.cashier, `${s.path}/discharge/preview`)
    expect.soft(preview.status).toBe(200)
    if (preview.ok) expect(inpatientSettlementPreviewSchema.parse(await preview.json())).toMatchObject({ status: 'cleared', financialStatus: 'settled', chargesFen: 0, depositFen: 100000 })
    const referrals = await s.request(s.registrar, '/api/his/v1/inpatient/referrals')
    expect.soft(referrals.status).toBe(200)
    if (referrals.ok) expect(inpatientReferralListSchema.parse(await referrals.json())).toEqual({ items: [] })
    const pharmacyList = await s.request(pharmacist, '/api/his/v1/inpatient/pharmacy/admissions')
    expect.soft(pharmacyList.status).toBe(200)
    if (pharmacyList.ok) expect(inpatientPharmacyListSchema.parse(await pharmacyList.json())).toEqual({ items: [] })
    const pharmacy = await s.request(pharmacist, `${s.path}/pharmacy`)
    expect.soft(pharmacy.status).toBe(403)
    for (const [cookie, path] of [[s.nurse, `${s.path}/charges`], [s.registrar, `${s.path}/discharge/preview`], [s.cashier, '/api/his/v1/inpatient/referrals'], [s.cashier, '/api/his/v1/inpatient/pharmacy/admissions'], [s.registrar, `${s.path}/pharmacy`]] as const) expect((await s.request(cookie, path)).status).toBe(403)
    for (const cookie of [s.registrar, s.cashier, pharmacist]) for (const path of [`${s.path}/record`, `${s.path}/clinical`]) expect((await s.request(cookie, path)).status).toBe(403)
    const currentPatient = repository.read(context, 'Patient', s.patient.id)
    for (const [cookie, path, input] of [
      [s.registrar, '/api/his/v1/inpatient/admissions', { expectedEpoch: context.epoch, patientId: s.patient.id, patientVersion: currentPatient.meta!.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 0 }],
      [s.cashier, `${s.path}/discharge/settle`, { encounterVersion: archived.data.snapshot.fees.encounterVersion, fingerprint: archived.data.snapshot.fees.fingerprint, expectedChargesFen: 0, expectedBalanceFen: -100000 }],
      [pharmacist, `${s.path}/executions/dispense`, { executionId: 'synthetic-execution', expectedExecutionVersion: 1, lotSelections: [{ lotId: 'synthetic-lot', expectedVersion: 1, quantity: 1 }] }],
    ] as const) {
      const response = await s.request(cookie, path, input)
      expect(response.status).toBe(409)
      expect((await response.json()).error.code).toBe('CONTEXT_INACTIVE')
    }
    // 只读入口使用current不恢复completed Run的写权限。
    const inactiveWrite = await s.request(s.nurse, `${s.path}/transfers/receive`, { encounterVersion: archived.data.snapshot.fees.encounterVersion, transferId: 'synthetic-transfer', expectedTransferVersion: 1, bedId: 'bed-general-1' })
    expect(inactiveWrite.status).toBe(409)
    expect((await inactiveWrite.json()).error.code).toBe('CONTEXT_INACTIVE')
  })
  it('同净额的零元冲正仍使审核失效，分类净额归原费用类别', async () => {
    const s = await setup(100000, true), coder = await s.login('medical-records'), admin = await s.login('admin')
    s.runtime.database.driver.prepare('UPDATE inpatient_bed SET daily_price_fen=0 WHERE bed_id=?').run('bed-general-1')
    expect((await s.request(admin, '/api/sim/v1/scenario-runs/scenario-run-1/actions/advance-time', { expectedVirtualTime: '2026-08-24T09:00:00+08:00', targetVirtualTime: '2026-08-25T00:00:00+08:00' })).status).toBe(200)
    expect((await confirm(s)).status).toBe(200)
    const admission = (await (await s.request(s.doctor, s.path)).json()).admission
    const issue = (await (await s.request(s.doctor, `${s.path}/discharge/issue`, { encounterVersion: admission.versionId, reason: '完成治疗' })).json()).data.admission
    expect((await s.request(s.nurse, `${s.path}/discharge/depart`, { encounterVersion: issue.versionId, reason: '已核对', departureMethod: 'home' })).status).toBe(200)
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    expect((await s.request(coder, `${s.path}/record/review`, { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash, outcome: 'approved' })).status).toBe(200)
    const charge = draft.snapshot.fees.charges[0]
    expect((await s.request(s.cashier, `${s.path}/charges/reverse`, { chargeId: charge.id, expectedChargeVersion: charge.version, reason: '合成零元冲正' })).status).toBe(200)
    const changed = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect(changed.sourcesHash).not.toBe(draft.sourcesHash)
    expect(changed.reviewCurrent).toBe(false)
    expect(changed.snapshot.fees.chargesFen).toBe(0)
    expect(changed.snapshot.fees.categoryNetFen).toEqual({ bed: 0 })
  })
  it('申请不算实施；有实际操作必须显式选择本次执行，来源保留实际编码、术者和材料', async () => {
    const s = await setup(), catalog = await (await s.request(s.doctor, '/api/his/v1/inpatient/surgery-catalog')).json(), procedure = catalog.procedures[0]
    const issued = await s.request(s.doctor, `${s.path}/surgeries/request`, { encounterVersion: s.admission.versionId, procedureId: procedure.id, catalogVersion: procedure.version,
      surgeryType: 'elective', locationId: 'location-catheterization-lab', surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
      plannedFor: '2026-08-24T09:00:00+08:00', reason: '合成手术示教' })
    expect(issued.status).toBe(200)
    let request = (await issued.json()).data.requests[0]
    const before = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect(before.snapshot.clinical.operations).toEqual([])
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: before.sourcesHash, mainProcedureExecutionId: request.id })).status).toBe(409)
    for (const [cookie, action] of [[s.doctor, 'confirm-consent'], [s.nurse, 'check-preop']] as const) {
      const prepared = await s.request(cookie, `${s.path}/surgeries/${action}`, {
        requestId: request.id, expectedRequestVersion: request.version,
        ...(action === 'confirm-consent' ? { expectedDiagnosisRevision: 0, signerRole: 'patient', signerName: s.admission.patientName, patientChoice: 'agree' } : {}),
        note: '准备核对完成',
      })
      expect(prepared.status).toBe(200)
      request = (await prepared.json()).data.requests[0]
    }
    const executed = await s.request(s.doctor, `${s.path}/surgeries/execute`, { requestId: request.id, expectedRequestVersion: request.version, procedureId: procedure.id, catalogVersion: procedure.version, note: '实际手术示教完成', materials: [] })
    expect(executed.status).toBe(200)
    const execution = (await executed.json()).data.executions[0]
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json(), input = { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash }
    for (const main of [null, request.id, randomUUID()])
      expect((await s.request(s.doctor, `${s.path}/record/submit`, { ...input, mainProcedureExecutionId: main })).status).toBe(409)
    const submitted = await s.request(s.doctor, `${s.path}/record/submit`, { ...input, mainProcedureExecutionId: execution.id })
    expect(submitted.status).toBe(200)
    const saved = (await submitted.json()).data
    expect(saved.revision.snapshot.clinical.operations[0]).toMatchObject({ id: execution.id, primary: true, actualProcedure: { coding: procedure.coding }, practitionerRoleId: 'practitioner-role-inpatient-doctor', procedureVersion: '1', materials: [] })
    const coder = await s.login('medical-records')
    for (const review of [{ outcome: 'approved' as const }, { outcome: 'returned' as const, reason: '在院期间尚未离院不可提前退回' }]) {
      const premature = await s.request(coder, `${s.path}/record/review`, { expectedRevision: saved.revision.revision, expectedSourcesHash: saved.sourcesHash, ...review })
      expect(premature.status).toBe(409)
      expect((await premature.json()).error.code).toBe('INPATIENT_RECORD_INCOMPLETE')
    }
    expect((await (await s.request(coder, `${s.path}/record`)).json()).reviews).toEqual([])
  })
  it('首页公开写拒绝缺Cookie或恶意Origin，错误来源不产生修订', async () => {
    const s = await setup(), coder = await s.login('medical-records'), draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    for (const [action, cookie, input] of [['submit', s.doctor, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null }], ['review', coder, { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash, outcome: 'approved' }], ['archive', coder, { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }]] as const) {
      for (const headers of [{ cookie, origin: 'https://untrusted.example' }, { origin: 'http://localhost' }]) {
        const response = await s.runtime.app.request(`${s.path}/record/${action}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input }) })
        expect([401, 403]).toContain(response.status)
      }
    }
    expect((await (await s.request(s.doctor, `${s.path}/record`)).json()).revision).toBeUndefined()
  })
  it('缺核心字段或院内备用编码不能批准；退回须附原因且保留独立审核事实', async () => {
    const s = await setup(), coder = await s.login('medical-records')
    await finish(s)
    let draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    const first = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    const incomplete = await s.request(coder, `${s.path}/record/review`, { ...first, outcome: 'approved' })
    expect(incomplete.status).toBe(409)
    expect((await incomplete.json()).error.code).toBe('INPATIENT_RECORD_INCOMPLETE')
    const clinical = await (await s.request(s.doctor, `${s.path}/clinical`)).json(), catalog = await (await s.request(s.doctor, '/api/his/v1/inpatient/clinical-catalog')).json()
    expect((await s.request(s.doctor, `${s.path}/diagnoses/confirm`, { encounterVersion: clinical.encounterVersion, expectedRevision: 0, entries: [{ catalogItemId: catalog.diagnoses[0].id, role: 'primary', admissionCondition: '1' }] })).status).toBe(200)
    draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    const expected = { expectedRevision: 2, expectedSourcesHash: draft.sourcesHash }
    const unsupported = await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })
    expect(unsupported.status).toBe(409)
    expect((await unsupported.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'returned' })).status).toBe(400)
    const returned = await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'returned', reason: '请经正式诊断入口补充临床版编码' })
    expect(returned.status).toBe(200)
    expect((await returned.json()).data.reviews).toMatchObject([{ revision: 2, outcome: 'returned', reason: '请经正式诊断入口补充临床版编码' }])
  })
  it('即使已重新审核且合计不变，原结算逐项资金与当前账不符仍拒绝归档', async () => {
    const s = await setup(100000, true), coder = await s.login('medical-records')
    await finish(s)
    expect((await confirm(s)).status).toBe(200)
    // 受控损坏fixture：合计字段不变，原结算中的预交金明细与真实资金差一分。
    s.runtime.database.driver.prepare("UPDATE inpatient_settlement SET preview_json=json_set(preview_json,'$.transactions[0].amountFen',100001) WHERE admission_id=?").run(s.admission.id)
    const draft = await (await s.request(s.doctor, `${s.path}/record`)).json()
    expect((await s.request(s.doctor, `${s.path}/record/submit`, { expectedRevision: 0, expectedSourcesHash: draft.sourcesHash, mainProcedureExecutionId: null })).status).toBe(200)
    const expected = { expectedRevision: 1, expectedSourcesHash: draft.sourcesHash }
    expect((await s.request(coder, `${s.path}/record/review`, { ...expected, outcome: 'approved' })).status).toBe(200)
    const archive = await s.request(coder, `${s.path}/record/archive`, expected)
    expect(archive.status).toBe(409)
    expect((await archive.json()).error.code).toBe('INPATIENT_RECORD_FINANCIAL_CONFLICT')
    expect((await (await s.request(coder, `${s.path}/record`)).json()).archive).toBeUndefined()
  })

})
async function confirm(s: Awaited<ReturnType<typeof setup>>, note = '本次正式诊断依据') {
  const clinical = await (await s.request(s.doctor, `${s.path}/clinical`)).json()
  return s.request(s.doctor, `${s.path}/diagnoses/confirm`, { encounterVersion: clinical.encounterVersion, expectedRevision: clinical.diagnosis.revision, entries: [{ catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09', role: 'primary', admissionCondition: '1', note }] })
}
async function finish(s: Awaited<ReturnType<typeof setup>>, withInsurance = false, clinicalOverride?: unknown) {
  const issued = await (await s.request(s.doctor, `${s.path}/discharge/issue`, { encounterVersion: s.admission.versionId, reason: '治疗完成', ...(clinicalOverride === undefined ? {} : { clinicalOverride }) })).json()
  expect(issued.data).toBeDefined()
  expect((await s.request(s.nurse, `${s.path}/discharge/depart`, { encounterVersion: issued.data.admission.versionId, reason: '已核对', departureMethod: 'home' })).status).toBe(200)
  if (withInsurance) {
    const insurancePath = `/api/his/v1/insurance/inpatient/${s.admission.id}`
    const command = (action: string, input: unknown) => s.runtime.app.request(`${insurancePath}/${action}`, {
      method: 'POST', headers: { cookie: s.cashier, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input, expectedVersions: {} }),
    })
    const response = await command('preview', { planCode: 'employee-v1' })
    expect(response.status).toBe(200)
    const preview = insurancePreviewResponseSchema.parse(await response.json()).data
    const confirmation = await command('confirm', { previewId: preview.previewId, commitToken: preview.commitToken })
    expect(confirmation.status).toBe(200)
    insuranceResponseSchema.parse(await confirmation.json())
  }
  const p = await (await s.request(s.cashier, `${s.path}/discharge/preview`)).json()
  const settled = await (await s.request(s.cashier, `${s.path}/discharge/settle`, { encounterVersion: p.encounterVersion, fingerprint: p.fingerprint, expectedChargesFen: p.chargesFen, expectedBalanceFen: p.balanceFen })).json()
  expect((await s.request(s.nurse, `${s.path}/discharge/clear`, { encounterVersion: settled.data.encounterVersion, reason: '床单位已清洁' })).status).toBe(200)
}
