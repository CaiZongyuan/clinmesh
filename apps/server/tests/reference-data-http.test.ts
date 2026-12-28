import { persona, StubSyntheaProvider, startConsultationCase } from './fixtures/consultation.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ReferenceConcept,
  referenceDiagnosisCatalogSearchSchema,
  referenceDataReleaseListSchema,
  referenceLaboratoryCatalogSearchSchema,
  referenceMedicationCatalogSearchSchema,
} from '@clinmesh/contracts/reference-data'
import {
  apiErrorSchema,
  caseLaboratoryCatalogSearchSchema,
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  issuePrescriptionResponseSchema,
  prescriptionDraftResponseSchema,
} from '@clinmesh/contracts/his'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import { initializeLiveWorld } from '../src/live-init.ts'
import { readServerStartupConfig } from '../src/config.ts'
import { prepareDevelopmentDatabases } from '../src/development-database-prepare.ts'
import { isServerDevelopmentMode } from '../src/kernel/deployment-policy.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import {
  createClinMeshRuntime as createLiveRuntime,
  createClinMeshServerRuntime,
  type ClinMeshServerRuntime,
  type CreateClinMeshSliceRuntimeOptions,
} from '../src/runtime.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { openReferenceDatabase } from '../src/infrastructure/sqlite/reference-database.ts'
import {
  REFERENCE_DATA_PORT,
  REFERENCE_PROVIDER_PORT,
  syntheticNhcMedicalServiceSnapshot,
  syntheticNhsaMedicationProductSnapshot,
  syntheticWstValueSetSnapshot,
} from '../src/modules/hospital-catalog/index.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('Reference Data HTTP contract', () => {
  const runtimes: Array<Pick<ClinMeshServerRuntime, 'close'>> = []
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { force: true, recursive: true })))
  })

  async function signIn(
    runtime: Pick<ClinMeshServerRuntime, 'app'>,
    password: string,
    email: string,
  ): Promise<string> {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  async function createRuntime(input: {
    activeReferenceReleaseId?: string
    databasePath?: string
    migrationMode?: 'apply' | 'verify'
    password?: string
    referenceDatabasePath?: string
    referenceDatabaseVerifyMode?: 'full' | 'metadata'
  } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-http-'))
    temporaryDirectories.push(directory)
    const password = input.password ?? `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      ...(input.activeReferenceReleaseId === undefined
        ? {}
        : { activeReferenceReleaseId: input.activeReferenceReleaseId }),
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'test-persona',
      chatCompletionsProvider: { completeJson: async () => ({ content: JSON.stringify(persona), model: 'test-persona' }) },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: input.databasePath ?? join(directory, 'operational.sqlite'),
      demoPassword: password,
      migrationMode: input.migrationMode ?? 'apply',
      ...(input.referenceDatabasePath === undefined
        ? {}
        : { referenceDatabasePath: input.referenceDatabasePath }),
      ...(input.referenceDatabaseVerifyMode === undefined
        ? {}
        : { referenceDatabaseVerifyMode: input.referenceDatabaseVerifyMode }),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  it('按持久化药品 ID 精确恢复包装与途径，不依赖搜索结果页', async () => {
    const { runtime, password } = await createRuntime()
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const product = syntheticNhsaMedicationProductSnapshot[0]!
    const response = await runtime.app.request(`/api/his/v1/reference-catalogs/medications?productId=${encodeURIComponent(product.id)}`, { headers: { cookie } })
    expect(response.status).toBe(200)
    const result = referenceMedicationCatalogSearchSchema.parse(await response.json())
    expect(result.total).toBe(1)
    expect(result.items).toEqual([expect.objectContaining({ id: product.id, genericName: product.genericName, packageDescription: product.packageDescription, manufacturer: product.manufacturer })])
    expect(result.items[0]?.allowedRouteCodes).toContain(result.items[0]?.defaultRouteCode)
    const missing = await runtime.app.request('/api/his/v1/reference-catalogs/medications?productId=unknown-product', { headers: { cookie } })
    expect(missing.status).toBe(200)
    expect(referenceMedicationCatalogSearchSchema.parse(await missing.json()).items).toEqual([])
  })

  async function addUpdatedReferenceRelease(directory: string, databasePath: string): Promise<void> {
    const artifact = `${JSON.stringify({
      concepts: [{
        code: 'I10',
        display: '新版原发性高血压',
        domain: 'diagnosis',
        id: 'diagnosis:hypertension',
        sourceLocator: 'updated[0]',
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2023',
      }, {
        code: '58410-2',
        display: '新版血常规组合',
        domain: 'laboratory',
        id: 'laboratory:cbc-panel',
        laboratory: {
          category: 'hematology',
          resultType: 'panel',
          specimen: 'blood',
        },
        sourceLocator: 'updated[1]',
        status: 'active',
        system: 'http://loinc.org',
        version: '2.84',
      }],
      medicationProducts: syntheticNhsaMedicationProductSnapshot.map((product, index) => (
        index === 0 ? { ...product, genericName: `新版${product.genericName}` } : product
      )),
      schemaVersion: '1',
      services: syntheticNhcMedicalServiceSnapshot,
      valueSetEntries: syntheticWstValueSetSnapshot,
    })}\n`
    const artifactPath = join(directory, 'updated-reference.json')
    const manifestPath = join(directory, 'updated-release.json')
    await writeFile(artifactPath, artifact)
    await writeFile(manifestPath, `${JSON.stringify({
      createdAt: '2026-08-29T00:00:00.000Z',
      releaseId: 'reference-http-test-v2',
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'generated',
        artifactPath: 'updated-reference.json',
        checksum: createHash('sha256').update(artifact).digest('hex'),
        licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-29T00:00:00.000Z',
        sourceId: 'synthetic-updated-reference',
        sourceUrl: 'https://example.test/reference/synthetic-updated',
        upstreamVersion: 'synthetic-2026-v2',
      }],
    })}\n`)
    await runReferenceDatabaseCli([
      'import', '--database', databasePath, '--manifest', manifestPath,
    ])
  }

  async function createReferenceDatabase(
    directory: string,
    medicationProducts = syntheticNhsaMedicationProductSnapshot,
    extraConcepts: ReferenceConcept[] = [],
  ): Promise<string> {
    const databasePath = join(directory, 'reference.sqlite')
    const artifactJson = `${JSON.stringify({
      concepts: [{
        code: 'R50.900',
        display: '发热',
        domain: 'diagnosis',
        id: 'diagnosis:fever',
        sourceLocator: 'concepts[0]',
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      }, {
        code: 'I10',
        display: '原发性高血压',
        domain: 'diagnosis',
        id: 'diagnosis:hypertension',
        sourceLocator: 'concepts[1]',
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      }, {
        code: '8310-5',
        display: '体温',
        domain: 'laboratory',
        id: 'laboratory:body-temperature',
        sourceLocator: 'concepts[2]',
        status: 'active',
        system: 'http://loinc.org',
        version: '2.83',
      }, {
        code: '58410-2',
        display: '血常规组合',
        domain: 'laboratory',
        id: 'laboratory:cbc-panel',
        laboratory: {
          category: 'hematology',
          resultType: 'panel',
          specimen: 'blood',
        },
        sourceLocator: 'concepts[4]',
        status: 'active',
        system: 'http://loinc.org',
        version: '2.83',
      }, {
        code: '8310-5',
        display: '体温（旧版本）',
        domain: 'laboratory',
        id: 'laboratory:body-temperature-legacy',
        sourceLocator: 'concepts[3]',
        status: 'active',
        system: 'http://loinc.org',
        version: '2.82',
      }, ...Array.from({ length: 120 }, (_, index) => ({
        code: `Z${String(index).padStart(3, '0')}`,
        display: `目录诊断 ${String(index).padStart(3, '0')}`,
        domain: 'diagnosis',
        id: `diagnosis:catalog-${String(index).padStart(3, '0')}`,
        sourceLocator: `concepts[${index + 5}]`,
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      })), ...extraConcepts],
      medicationProducts,
      schemaVersion: '1',
      services: syntheticNhcMedicalServiceSnapshot,
      valueSetEntries: syntheticWstValueSetSnapshot,
    })}\n`
    const checksum = createHash('sha256').update(artifactJson).digest('hex')
    await writeFile(join(directory, 'concepts.json'), artifactJson)
    await writeFile(join(directory, 'release.json'), `${JSON.stringify({
      createdAt: '2026-08-28T00:00:00.000Z',
      releaseId: 'reference-http-test-v1',
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'bundled-fixture',
        artifactPath: 'concepts.json',
        checksum,
        licenseId: 'CC0-1.0',
        publishedAt: '2026-08-28',
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'synthetic-diagnosis',
        sourceUrl: 'https://example.test/reference/synthetic-diagnosis',
        upstreamVersion: 'synthetic-2026',
      }],
    })}\n`)
    await runReferenceDatabaseCli(['migrate', '--database', databasePath])
    await runReferenceDatabaseCli([
      'import', '--database', databasePath, '--manifest', join(directory, 'release.json'),
    ])
    return databasePath
  }

  it('shows the configured release to administrators and rejects ordinary roles', async () => {
    const referenceDirectory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-source-'))
    temporaryDirectories.push(referenceDirectory)
    const referenceDatabasePath = await createReferenceDatabase(referenceDirectory)
    const searchDatabase = openReferenceDatabase({
      busyTimeoutMs: 5_000,
      databasePath: referenceDatabasePath,
      readonly: true,
    })
    const queryPlan = z.array(z.object({ detail: z.string() }).passthrough()).parse(
      searchDatabase.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT reference_concept.concept_id
        FROM reference_concept
        JOIN reference_concept_fts
          ON reference_concept_fts.rowid = reference_concept.rowid
        WHERE reference_concept.release_id = ?
          AND reference_concept.domain = 'diagnosis'
          AND reference_concept_fts MATCH ?
        LIMIT 20
      `).all('reference-http-test-v1', '"目录诊断"'),
    )
    expect(queryPlan.some(row => /VIRTUAL TABLE INDEX/i.test(row.detail))).toBe(true)
    searchDatabase.close()
    const { password, runtime } = await createRuntime({
      activeReferenceReleaseId: 'reference-http-test-v1',
      referenceDatabasePath,
    })
    const administratorCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')

    const administratorResponse = await runtime.app.request('/api/his/v1/reference-data/releases', {
      headers: { cookie: administratorCookie },
    })
    expect(administratorResponse.status).toBe(200)
    expect(referenceDataReleaseListSchema.parse(await administratorResponse.json())).toMatchObject({
      items: [{ conceptCount: 125, releaseId: 'reference-http-test-v1', sourceCount: 1 }],
    })

    const doctorResponse = await runtime.app.request('/api/his/v1/reference-data/releases', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorResponse.status).toBe(403)
  })

  it('按持久化诊断 ID 恢复名称与编码，未知或停用 ID 不回退到搜索列表', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-exact-diagnosis-'))
    temporaryDirectories.push(directory)
    const referenceDatabasePath = await createReferenceDatabase(directory, syntheticNhsaMedicationProductSnapshot, [{ id: 'diagnosis:retired', code: 'OLD', display: '停用诊断', domain: 'diagnosis', system: 'urn:synthetic', version: '1', status: 'inactive', sourceLocator: 'synthetic' }])
    const { password, runtime } = await createRuntime({ referenceDatabasePath })
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    for (const conceptId of ['diagnosis:catalog-119', 'diagnosis:unknown', 'diagnosis:retired']) {
      const response = await runtime.app.request(`/api/his/v1/reference-catalogs/diagnoses?${new URLSearchParams({ conceptId })}`, { headers: { cookie } })
      expect(response.status).toBe(200)
      const result = referenceDiagnosisCatalogSearchSchema.parse(await response.json())
      expect(result.items).toEqual(conceptId === 'diagnosis:catalog-119' ? [expect.objectContaining({ id: conceptId, display: '目录诊断 119', code: 'Z119' })] : [])
      expect(result.total).toBe(result.items.length)
    }
    const invalid = await runtime.app.request('/api/his/v1/reference-catalogs/diagnoses?conceptId=', { headers: { cookie } })
    expect(invalid.status).toBe(400)
  })

  it('searches the current diagnosis, medication, and laboratory catalogs with bounded pages', async () => {
    const referenceDirectory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-search-'))
    temporaryDirectories.push(referenceDirectory)
    const referenceDatabasePath = await createReferenceDatabase(referenceDirectory)
    const { password, runtime } = await createRuntime({ referenceDatabasePath })
    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')

    const diagnosesResponse = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=1&query=%E5%8E%9F%E5%8F%91%E6%80%A7',
      { headers: { cookie: doctorCookie } },
    )
    if (diagnosesResponse.status !== 200) {
      throw new Error(`Diagnosis catalog search failed: ${await diagnosesResponse.text()}`)
    }
    expect(referenceDiagnosisCatalogSearchSchema.parse(await diagnosesResponse.json())).toEqual({
      items: [{
        code: 'I10',
        display: '原发性高血压',
        domain: 'diagnosis',
        id: 'diagnosis:hypertension',
        sourceLocator: 'concepts[1]',
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      }],
      page: 1,
      pageSize: 1,
      releaseId: 'reference-http-test-v1',
      total: 1,
    })

    const diagnosisPageResponse = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=2&pageSize=10&query=%E7%9B%AE%E5%BD%95%E8%AF%8A%E6%96%AD',
      { headers: { cookie: doctorCookie } },
    )
    expect(diagnosisPageResponse.status).toBe(200)
    const diagnosisPage = referenceDiagnosisCatalogSearchSchema.parse(
      await diagnosisPageResponse.json(),
    )
    expect(diagnosisPage).toMatchObject({ page: 2, pageSize: 10, total: 120 })
    expect(diagnosisPage.items).toHaveLength(10)
    expect(diagnosisPage.items[0]).toMatchObject({ code: 'Z010', display: '目录诊断 010' })

    const medicationsResponse = await runtime.app.request(
      '/api/his/v1/reference-catalogs/medications?page=1&pageSize=2&query=%E5%AF%B9%E4%B9%99%E9%85%B0%E6%B0%A8%E5%9F%BA%E9%85%9A',
      { headers: { cookie: doctorCookie } },
    )
    expect(medicationsResponse.status).toBe(200)
    expect(referenceMedicationCatalogSearchSchema.parse(await medicationsResponse.json()))
      .toMatchObject({
        items: [expect.objectContaining({
          allowedRouteCodes: ['PO'],
          code: 'CM-NHSA-PRODUCT-ACETAMINOPHEN',
          defaultRouteCode: 'PO',
          genericName: '对乙酰氨基酚片',
          status: 'active',
        })],
        page: 1,
        pageSize: 2,
        releaseId: 'reference-http-test-v1',
        total: 1,
      })

    const laboratoryResponse = await runtime.app.request(
      '/api/his/v1/reference-catalogs/laboratory?page=1&pageSize=20&query=%E8%A1%80%E5%B8%B8%E8%A7%84',
      { headers: { cookie: doctorCookie } },
    )
    expect(laboratoryResponse.status).toBe(200)
    expect(referenceLaboratoryCatalogSearchSchema.parse(await laboratoryResponse.json()))
      .toMatchObject({
        items: [{ code: '58410-2', display: '血常规组合', status: 'active' }],
        releaseId: 'reference-http-test-v1',
        total: 1,
      })

    const laboratoryPages = await Promise.all([1, 2].map(async page => (
      referenceLaboratoryCatalogSearchSchema.parse(await (await runtime.app.request(
        `/api/his/v1/reference-catalogs/laboratory?page=${page}&pageSize=1`,
        { headers: { cookie: doctorCookie } },
      )).json())
    )))
    expect(laboratoryPages.map(page => page.total)).toEqual([2, 2])
    expect(new Set(laboratoryPages.flatMap(page => page.items.map(item => (
      JSON.stringify([item.system, item.code])
    )))).size).toBe(2)

    const twoCharacterLaboratoryQuery = await runtime.app.request(
      '/api/his/v1/reference-catalogs/laboratory?page=1&pageSize=20&query=%E8%A1%80%E5%B8%B8',
      { headers: { cookie: doctorCookie } },
    )
    expect(twoCharacterLaboratoryQuery.status).toBe(200)
    expect(referenceLaboratoryCatalogSearchSchema.parse(
      await twoCharacterLaboratoryQuery.json(),
    )).toMatchObject({ items: [{ code: '58410-2' }], total: 1 })

    const twoCharacterMedicationQuery = await runtime.app.request(
      '/api/his/v1/reference-catalogs/medications?page=1&pageSize=20&query=%E5%AF%B9%E4%B9%99',
      { headers: { cookie: doctorCookie } },
    )
    expect(twoCharacterMedicationQuery.status).toBe(200)
    expect(referenceMedicationCatalogSearchSchema.parse(
      await twoCharacterMedicationQuery.json(),
    )).toMatchObject({ items: [expect.objectContaining({ genericName: '对乙酰氨基酚片' })], total: 1 })

    const oneCharacterMedicationQuery = await runtime.app.request(
      '/api/his/v1/reference-catalogs/medications?page=1&pageSize=20&query=%E5%AF%B9',
      { headers: { cookie: doctorCookie } },
    )
    expect(oneCharacterMedicationQuery.status).toBe(200)
    expect(referenceMedicationCatalogSearchSchema.parse(
      await oneCharacterMedicationQuery.json(),
    )).toMatchObject({ items: [expect.objectContaining({ genericName: '对乙酰氨基酚片' })], total: 1 })

    const oneCharacterQuery = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=%E8%A1%80',
      { headers: { cookie: doctorCookie } },
    )
    expect(oneCharacterQuery.status).toBe(400)
    const clientRelease = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=%E5%8E%9F%E5%8F%91%E6%80%A7&releaseId=other',
      { headers: { cookie: doctorCookie } },
    )
    expect(clientRelease.status).toBe(400)
  })

  it('matches every diagnosis term and orders FTS results by relevance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-search-'))
    temporaryDirectories.push(directory)
    const concept: ReferenceConcept = {
      id: 'concise', code: 'ZZZ', display: '合成测试诊断', domain: 'diagnosis',
      system: 'urn:synthetic:diagnosis', version: '1', sourceLocator: 'synthetic:test', status: 'active',
    }
    const referenceDatabasePath = await createReferenceDatabase(directory, undefined, [
      { ...concept, id: 'verbose', code: 'AAA', display: 'A合成测试诊断伴复杂表现的较长描述' }, concept,
    ])
    const { password, runtime } = await createRuntime({ referenceDatabasePath })
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const search = async (query: string) => {
      const response = await runtime.app.request(
        `/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=${encodeURIComponent(query)}`,
        { headers: { cookie } },
      )
      expect(response.status).toBe(200)
      return referenceDiagnosisCatalogSearchSchema.parse(await response.json())
    }
    expect((await search('测试诊断 合成')).items.map(item => item.id)).toEqual(['concise', 'verbose'])
    expect((await search('测试 ZZZ')).items.map(item => item.id)).toEqual(['concise'])
    expect((await search('测试 不存在')).total).toBe(0)
  })

  it('matches every medication search term and ranks concise matches before verbose matches', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-medication-search-'))
    temporaryDirectories.push(directory)
    const base = syntheticNhsaMedicationProductSnapshot[0]!
    const referenceDatabasePath = await createReferenceDatabase(directory, [
      { ...base, id: 'verbose', code: 'AAA', genericName: 'A合成测试药片扩展名称用于相关度排序', manufacturer: '合成药厂' },
      { ...base, id: 'concise', code: 'ZZZ', genericName: '合成测试药片', manufacturer: '合成药厂' },
      { ...base, id: 'other', code: 'BBB', genericName: '合成测试药片', manufacturer: '其他工厂' },
    ])
    const { password, runtime } = await createRuntime({ referenceDatabasePath })
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const search = async (query: string) => {
      const response = await runtime.app.request(
        `/api/his/v1/reference-catalogs/medications?page=1&pageSize=20&query=${encodeURIComponent(query)}`,
        { headers: { cookie } },
      )
      expect(response.status).toBe(200)
      return referenceMedicationCatalogSearchSchema.parse(await response.json())
    }
    expect((await search('测试药片 合成药厂')).items.map(item => item.id)).toEqual(['concise', 'verbose'])
    expect((await search('测试 药厂')).items.map(item => item.id).sort()).toEqual(['concise', 'verbose'])
    expect((await search('测试药片 不存在')).total).toBe(0)
    expect((await search('测试药片 "')).total).toBe(0)
  })

  it('freezes selected Reference coding when the system current release changes', async () => {
    const referenceDirectory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-snapshots-'))
    const operationalDirectory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-snapshot-db-'))
    temporaryDirectories.push(referenceDirectory, operationalDirectory)
    const referenceDatabasePath = await createReferenceDatabase(referenceDirectory)
    await addUpdatedReferenceRelease(referenceDirectory, referenceDatabasePath)
    const databasePath = join(operationalDirectory, 'operational.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`
    const first = await createRuntime({
      activeReferenceReleaseId: 'reference-http-test-v1',
      databasePath,
      password,
      referenceDatabasePath,
    })
    const doctorCookie = await signIn(first.runtime, password, 'doctor@demo.clinmesh.local')
    const headers = () => ({
      'content-type': 'application/json',
      cookie: doctorCookie,
      'idempotency-key': randomUUID(),
      origin: 'http://localhost',
    })
    const generated = await startConsultationCase(first.runtime, password)
    const startResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${generated.encounterId}/actions/start-first-visit`, {
        method: 'POST', headers: headers(), body: JSON.stringify({
          expectedVersions: { [`Encounter/${generated.encounterId}`]: generated.encounterVersion, [`Task/${generated.doctorTaskId}`]: '1' },
          input: {},
        }),
      },
    )
    expect(startResponse.status).toBe(200)
    const started = { encounterId: generated.encounterId, caseId: generated.outpatientCaseId }
    const encounterReference = `Encounter/${started.encounterId}`
    await signInitialOutpatientDocument(first.runtime, doctorCookie, started.caseId)

    const diagnosisDraftResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: '3' },
          input: {
            entries: [{ catalogItemId: 'diagnosis:hypertension', role: 'primary' }],
            expectedDraftVersion: 0,
          },
        }),
        headers: headers(),
        method: 'PUT',
      },
    )
    expect(diagnosisDraftResponse.status).toBe(200)
    const diagnosisDraft = diagnosisDraftResponseSchema.parse(
      await diagnosisDraftResponse.json(),
    ).data
    const diagnosisResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: '3' },
          input: { expectedDraftVersion: diagnosisDraft.draftVersion },
        }),
        headers: headers(),
        method: 'POST',
      },
    )
    expect(diagnosisResponse.status).toBe(200)
    const diagnosis = confirmDiagnosisResponseSchema.parse(await diagnosisResponse.json()).data
    expect(diagnosis.confirmation.entries[0]).toMatchObject({
      code: 'I10',
      display: '原发性高血压',
      system: 'urn:clinmesh:reference:nhsa-diagnosis',
    })

    const product = syntheticNhsaMedicationProductSnapshot[0]!
    const prescriptionDraftResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: product.id,
              courseDays: 3,
              doseText: product.strength,
              frequencyCode: 'QD',
              quantity: 1,
              routeCode: 'PO',
            }],
          },
        }),
        headers: headers(),
        method: 'PUT',
      },
    )
    expect(prescriptionDraftResponse.status).toBe(200)
    const prescriptionDraft = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftResponse.json(),
    ).data
    const prescriptionResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
          input: { expectedDraftVersion: prescriptionDraft.draftVersion },
        }),
        headers: headers(),
        method: 'POST',
      },
    )
    expect(prescriptionResponse.status).toBe(200)
    const prescription = issuePrescriptionResponseSchema.parse(
      await prescriptionResponse.json(),
    ).data.prescriptions[0]!
    expect(prescription.items[0]).toMatchObject({
      catalogItemId: product.id,
      display: product.genericName,
    })

    const caseLaboratoryCatalogResponse = await first.runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}/reference-catalogs/laboratory?page=1&pageSize=20&query=%E8%A1%80%E5%B8%B8`,
      { headers: { cookie: doctorCookie } },
    )
    expect(caseLaboratoryCatalogResponse.status).toBe(200)
    const caseLaboratoryCatalog = await caseLaboratoryCatalogResponse.json()
    expect(JSON.stringify(caseLaboratoryCatalog)).not.toContain('resultGeneration')
    expect(caseLaboratoryCatalogSearchSchema.parse(caseLaboratoryCatalog)).toMatchObject({
      items: [],
      total: 0,
    })

    const laboratoryDraftResponse = await first.runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
          input: {
            catalogItemId: 'laboratory:cbc-panel',
            expectedDraftVersion: 0,
            indicationCode: 'clinical-evaluation',
          },
        }),
        headers: headers(),
        method: 'PUT',
      },
    )
    expect(laboratoryDraftResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await laboratoryDraftResponse.json())).toMatchObject({
      error: {
        code: 'CATALOG_CONFLICT',
        message: 'The catalog item is unavailable',
      },
    })

    expect(JSON.parse((first.runtime.database.driver.prepare(`
      SELECT coding_snapshot_json FROM diagnosis_entry LIMIT 1
    `).get() as { coding_snapshot_json: string }).coding_snapshot_json)).toMatchObject({
      display: '原发性高血压', version: '2022',
    })
    expect(JSON.parse((first.runtime.database.driver.prepare(`
      SELECT medication_snapshot_json FROM prescription_item LIMIT 1
    `).get() as { medication_snapshot_json: string }).medication_snapshot_json)).toMatchObject({
      genericName: product.genericName,
    })

    await first.runtime.close()
    runtimes.splice(runtimes.indexOf(first.runtime), 1)
    const second = await createRuntime({
      activeReferenceReleaseId: 'reference-http-test-v2',
      databasePath,
      migrationMode: 'verify',
      password,
      referenceDatabasePath,
    })
    const restartedDoctorCookie = await signIn(
      second.runtime,
      password,
      'doctor@demo.clinmesh.local',
    )
    const detailResponse = await second.runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(detailResponse.status).toBe(200)
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail.diagnosis?.confirmation?.entries[0]?.display).toBe('原发性高血压')
    expect(detail.medicationConclusion?.prescriptions?.[0]?.items[0]?.display).toBe(product.genericName)
    expect(JSON.stringify(detail)).not.toMatch(/新版原发性高血压|新版血常规组合/)
  })

  it('starts without an external reference database and exposes the built-in release to administrators', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const response = await runtime.app.request('/api/his/v1/reference-data/releases', {
      headers: { cookie },
    })
    expect(response.status).toBe(200)
    const release = referenceDataReleaseListSchema.parse(await response.json()).items[0]
    expect(release).toMatchObject({
        conceptCount: 0,
        contentHash: '267068688e96aa978c718bc00868eaa526253bcf2f507e4b97a5a31a0585a2bf',
        medicationProductCount: 3,
        releaseId: 'clinmesh-hospital-reference-fixture-2026-12-21',
        serviceCount: 10,
        status: 'published',
        valueSetEntryCount: 6,
    })
    expect(release?.sources.map(source => source.checksum)).toEqual([
      'ac1bc45dbce12d8aaaa2da39faf350ac921dc991e3352a7484b1cbd2000ced6b',
      '969ecaa94d363ff2071d630dc3e25d6df7bb622b4cda27bb916d782ec33c52af',
      '36fc6be3ab504b8f48f1cacedaac2aaae42c648ee8cd2bb6cded99a130b05a13',
    ])
  })

  it.each(['development', 'production'])('handles an empty prepared reference database at Server startup in %s', async (nodeEnv) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-empty-reference-http-'))
    temporaryDirectories.push(directory)
    const referenceDatabasePath = join(directory, 'reference.sqlite')
    const databasePath = join(directory, 'operational.sqlite')
    await prepareDevelopmentDatabases({ databasePath, referenceDatabasePath })

    const password = 'Synthetic-empty-reference-http-password!'
    const { config, environment } = readServerStartupConfig({
      NODE_ENV: nodeEnv,
      CLINMESH_AUTH_SECRET: 'test-auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'test-cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: databasePath,
      CLINMESH_DEMO_PASSWORD: password,
      CLINMESH_GUIDELINE_DATABASE_PATH: join(directory, 'guidelines.sqlite'),
      CLINMESH_PUBLIC_ORIGIN: 'http://localhost',
      CLINMESH_REFERENCE_DATABASE_PATH: referenceDatabasePath,
      CLINMESH_REFERENCE_RELEASE_ID: 'synthetic-not-yet-installed-release',
    }, directory)
    const startup = createClinMeshServerRuntime({
      ...config,
      activeReferenceReleaseId: config.referenceReleaseId!,
      isDevelopmentMode: isServerDevelopmentMode(environment.NODE_ENV),
      migrationMode: 'verify',
      referenceDatabaseVerifyMode: config.referenceVerifyMode,
    }).then(runtime => {
      runtimes.push(runtime)
      return runtime
    })
    if (nodeEnv === 'production') {
      await expect(startup).rejects.toMatchObject({ code: 'REFERENCE_RELEASE_NOT_FOUND' })
      return
    }
    const runtime = await startup
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const response = await runtime.app.request('/api/his/v1/reference-catalogs/medications?page=1&pageSize=10', {
      headers: { cookie },
    })
    expect(response.status).toBe(200)
    const catalog = referenceMedicationCatalogSearchSchema.parse(await response.json())
    expect(catalog.releaseId).toBe('clinmesh-preview-reference-seed-v1')
    expect(catalog.total).toBe(17)
    expect(catalog.items).toHaveLength(10)
    const capabilities = await runtime.app.request('/api/assembly/v1/capabilities', { headers: { cookie } })
    expect(capabilities.status).toBe(200)
    expect(capabilityMatrixResponseSchema.parse(await capabilities.json())).toMatchObject({
      referenceDataLevel: 'builtin-seed',
      guidelineVerificationLevel: 'anchor-fingerprint',
    })
    await expect(runtime.resolvePort(REFERENCE_PROVIDER_PORT).lookupMedication({})).resolves.toMatchObject({
      releaseId: catalog.releaseId,
      total: catalog.total,
    })
    for (const [alias, standard] of [['1500904A', '1100301A'], ['1700303A', '2000404A']]) {
      for (const [query, expectedCodes] of [[alias, []], [standard, [standard]]] as const) {
        const response = await runtime.app.request(
          `/api/his/v1/reference-catalogs/laboratory?page=1&pageSize=20&query=${query}`,
          { headers: { cookie } },
        )
        expect(response.status).toBe(200)
        const result = referenceLaboratoryCatalogSearchSchema.parse(await response.json())
        expect(result.items.map(item => item.code)).toEqual(expectedCodes)
      }
    }
    for (const code of ['Z03.9', 'Z71.1', 'Z71.9', 'R05', 'R51'] as const) {
      const conceptId = `preview-diagnosis:${code}`
      const diagnosisResponse = await runtime.app.request(
        `/api/his/v1/reference-catalogs/diagnoses?${new URLSearchParams({ conceptId })}`,
        { headers: { cookie } },
      )
      expect(diagnosisResponse.status).toBe(200)
      const diagnosisResult = referenceDiagnosisCatalogSearchSchema.parse(await diagnosisResponse.json())
      expect(diagnosisResult.items).toEqual([expect.objectContaining({ code, id: conceptId })])
    }
  })

  it('keeps seed and anchor fallback disabled in live even when running in development mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-live-reference-http-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'operational.sqlite')
    const referenceDatabasePath = join(directory, 'reference.sqlite')
    const adminEmail = 'admin@synthetic-live.example'
    const password = 'Synthetic-live-reference-http-password!'
    await initializeLiveWorld({ databasePath, adminEmail, adminDisplayName: '合成管理员', adminPassword: password, passwordHasher: FAST_TEST_PASSWORD_HASHER })
    await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
    const options = {
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence'],
        worldMode: 'live',
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
      guidelineAnchorFingerprintManifestPath: join(directory, 'must-not-read.json'),
      isDevelopmentMode: true,
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    } satisfies CreateClinMeshSliceRuntimeOptions
    await expect(createLiveRuntime({
      ...options, referenceDatabasePath, activeReferenceReleaseId: 'synthetic-not-yet-installed-release',
    })).rejects.toMatchObject({ code: 'REFERENCE_RELEASE_NOT_FOUND' })

    const runtime = await createLiveRuntime(options)
    runtimes.push(runtime)
    expect(runtime.worldMode).toBe('live')
    expect(runtime.resolvePort(REFERENCE_DATA_PORT).diagnosisInRelease(
      'clinmesh-preview-reference-seed-v1', 'preview-diagnosis:I10',
    )).toBeUndefined()
    const cookie = await signIn(runtime, password, adminEmail)
    const response = await runtime.app.request('/api/assembly/v1/capabilities', { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(capabilityMatrixResponseSchema.parse(await response.json())).toMatchObject({
      referenceDataLevel: 'fixture',
      guidelineVerificationLevel: 'unavailable',
    })
    await runtime.close()
    await createReferenceDatabase(directory)
    const mounted = await createLiveRuntime({ ...options, referenceDatabasePath, activeReferenceReleaseId: 'reference-http-test-v1' })
    runtimes.push(mounted)
    const referenceData = mounted.resolvePort(REFERENCE_DATA_PORT)
    expect(referenceData.current().releaseId).toBe('reference-http-test-v1')
    expect(referenceData.diagnosisInRelease('clinmesh-preview-reference-seed-v1', 'preview-diagnosis:I10')).toBeUndefined()
  })

  it('switches the workspace to the mounted reference release and preserves the initial Epoch binding', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-seed-switch-'))
    temporaryDirectories.push(directory)
    const guidelineDatabasePath = join(directory, 'guideline.sqlite')
    new GuidelineCorpus({ databasePath: guidelineDatabasePath }).close()
    const password = 'Synthetic-offline-seed-switch!'
    const options = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'operational.sqlite'),
      trustedOrigins: ['http://localhost'],
      demoPassword: password,
      guidelineDatabasePath,
      isDevelopmentMode: true,
      migrationMode: 'apply' as const,
      activeReferenceReleaseId: 'reference-http-test-v2',
    }
    const readAdmin = async <T>(runtime: ClinMeshServerRuntime, path: string, schema: z.ZodType<T>) => {
      const cookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
      const response = await runtime.app.request(path, { headers: { cookie } })
      expect(response.status).toBe(200)
      return schema.parse(await response.json())
    }
    const capsPath = '/api/assembly/v1/capabilities'
    const packsPath = '/api/data/v1/packs?packKind=reference-package'
    const packList = z.object({ active: z.array(z.object({ scope: z.string(), version: z.string() })) })
    const first = await createClinMeshServerRuntime(options)
    try {
      expect(await readAdmin(first, capsPath, capabilityMatrixResponseSchema)).toMatchObject({
        referenceDataLevel: 'builtin-seed', guidelineVerificationLevel: 'full-text',
      })
      expect(await readAdmin(first, packsPath, packList)).toMatchObject({
        active: expect.arrayContaining([
          expect.objectContaining({ scope: 'workspace:workspace-demo', version: 'clinmesh-preview-reference-seed-v1' }),
        ]),
      })
    } finally {
      await first.close()
    }
    const referenceDatabasePath = join(directory, 'reference.sqlite')
    await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
    await addUpdatedReferenceRelease(directory, referenceDatabasePath)
    const second = await createClinMeshServerRuntime({ ...options, referenceDatabasePath })
    runtimes.push(second)
    expect(await readAdmin(second, capsPath, capabilityMatrixResponseSchema)).toMatchObject({
      referenceDataLevel: 'full', guidelineVerificationLevel: 'full-text',
    })
    expect(await readAdmin(second, packsPath, packList)).toMatchObject({
      active: expect.arrayContaining([
        expect.objectContaining({ scope: 'workspace:workspace-demo', version: 'reference-http-test-v2' }),
        expect.objectContaining({ scope: 'epoch:workspace-demo:epoch-1', version: 'clinmesh-preview-reference-seed-v1' }),
      ]),
    })
  })

  it('derives all eight controlled routes at the Reference medication read boundary without changing reference_medication_product schema', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-routes-'))
    temporaryDirectories.push(directory)
    const base = syntheticNhsaMedicationProductSnapshot[0]!
    const products = [
      { ...base, id: 'ref-po', code: 'REF-PO', genericName: '氨氯地平片', dosageForm: '片剂' },
      { ...base, id: 'ref-sl', code: 'REF-SL', genericName: '硝酸甘油舌下片', dosageForm: '舌下片' },
      { ...base, id: 'ref-inh', code: 'REF-INH', genericName: '布地奈德吸入气雾剂', dosageForm: '吸入气雾剂' },
      { ...base, id: 'ref-top', code: 'REF-TOP', genericName: '莫匹罗星软膏', dosageForm: '软膏剂' },
      { ...base, id: 'ref-ih', code: 'REF-IH', genericName: '依诺肝素钠注射液', dosageForm: '注射剂（预灌封）' },
      { ...base, id: 'ref-im', code: 'REF-IM', genericName: '维生素B12肌注液', dosageForm: '肌内注射剂' },
      { ...base, id: 'ref-ivgtt', code: 'REF-IVGTT', genericName: '0.9%氯化钠大容量注射液', dosageForm: '大容量注射液' },
      { ...base, id: 'ref-iv', code: 'REF-IV', genericName: '肝素钠注射液', dosageForm: '小容量注射剂' },
    ]
    const referenceDatabasePath = await createReferenceDatabase(directory, products)
    const refDb = openReferenceDatabase({ busyTimeoutMs: 5_000, databasePath: referenceDatabasePath, readonly: true })
    const columns = (refDb.driver.prepare('PRAGMA table_info(reference_medication_product)').all() as Array<{ name: string }>).map(col => col.name)
    refDb.close()
    expect(columns).not.toContain('default_route_code')
    expect(columns).not.toContain('allowed_route_codes')

    const { password, runtime } = await createRuntime({ referenceDatabasePath })
    const cookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const res = await runtime.app.request('/api/his/v1/reference-catalogs/medications?page=1&pageSize=20', {
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const searched = referenceMedicationCatalogSearchSchema.parse(await res.json())
    const byId = new Map(searched.items.map(item => [item.id, item]))
    expect(byId.get('ref-po')).toMatchObject({ defaultRouteCode: 'PO', allowedRouteCodes: ['PO'] })
    expect(byId.get('ref-sl')).toMatchObject({ defaultRouteCode: 'SL', allowedRouteCodes: ['SL'] })
    expect(byId.get('ref-inh')).toMatchObject({ defaultRouteCode: 'INH', allowedRouteCodes: ['INH'] })
    expect(byId.get('ref-top')).toMatchObject({ defaultRouteCode: 'TOP', allowedRouteCodes: ['TOP'] })
    expect(byId.get('ref-ih')).toMatchObject({ defaultRouteCode: 'IH', allowedRouteCodes: ['IH'] })
    expect(byId.get('ref-im')).toMatchObject({ defaultRouteCode: 'IM', allowedRouteCodes: ['IM'] })
    expect(byId.get('ref-ivgtt')).toMatchObject({ defaultRouteCode: 'IVGTT', allowedRouteCodes: ['IVGTT', 'IV'] })
    expect(byId.get('ref-iv')).toMatchObject({ defaultRouteCode: 'IV', allowedRouteCodes: ['IV', 'IVGTT', 'IH'] })
  })

  it('defaults runtime startup reference verification to metadata mode and enforces content hash verification in full mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-startup-mode-'))
    temporaryDirectories.push(directory)
    const referenceDatabasePath = await createReferenceDatabase(directory)
    const writable = openReferenceDatabase({ busyTimeoutMs: 5_000, databasePath: referenceDatabasePath })
    try {
      writable.driver.prepare(`
        UPDATE reference_concept SET display = '篡改诊断显示名' WHERE release_id = ? AND concept_id = ?
      `).run('reference-http-test-v1', 'diagnosis:hypertension')
    } finally {
      writable.close()
    }

    // Default startup mode uses metadata verification and boots without recomputing row-level release hashes.
    const { runtime } = await createRuntime({ referenceDatabasePath })
    expect(runtime.referenceData.current().releaseId).toBe('reference-http-test-v1')

    // Explicit full verification mode fails closed on row-level tampering.
    await expect(createRuntime({
      referenceDatabasePath,
      referenceDatabaseVerifyMode: 'full',
    })).rejects.toThrow('content hash mismatch')
  })
})
