import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { expect, type Page } from '@playwright/test'
import { commandResponseSchema, doctorCaseDetailSchema, outpatientInvestigationPriceSchema, pathologyServiceSnapshotSchema } from '@clinmesh/contracts/his'
import { imagingPreparationBatchSchema } from '@clinmesh/contracts/imaging'
import { pathologyPreparationBatchSchema } from '@clinmesh/contracts/pathology'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { sourceArtifactHash } from '../../server/src/modules/case-simulation/index.ts'
import { installSyntheticImagingAssets } from '../../server/tests/fixtures/imaging-catalog.ts'
import { installSyntheticPathologySlides } from '../../server/tests/fixtures/pathology-catalog.ts'
import { createInvestigationReferenceDatabase, type InvestigationReferenceOptions } from './investigation-workspace.fixture.ts'
import {
  extractIssuedInvestigationRequestIds,
  satisfyActiveInProgressOutpatientOrderPrerequisitesAndRefresh,
  signChangesetInWorkspace,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'

/** 只准备待诊病例，所有正式申请和应收均由浏览器中的医生工作流创建。 */
export async function startInvestigationBillingServer(webRoot: string, allKinds = false, options: InvestigationReferenceOptions & { patientRoot?: string; codedWhiteBloodCellCount?: boolean; includeCt?: boolean; pathologyBatch?: boolean; normalCardiovascularBaseline?: boolean } = {}) {
  const pathologyBatch = options.pathologyBatch === true
  const additionalLaboratoryItems = options.additionalLaboratoryItems ?? []
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-investigation-billing-'))
  let app: Awaited<ReturnType<typeof startBrowserServer>> | undefined
  try {
    const referenceDatabasePath = await createInvestigationReferenceDatabase(directory, [], options)
    const assets = { imagingAssetDirectory: join(directory, 'imaging-assets'), imagingCatalogDirectory: join(directory, 'imaging-catalog'),
      pathologyAssetDirectory: join(directory, 'pathology-assets'), pathologyCatalogDirectory: join(directory, 'pathology-catalog') }
    if (allKinds) {
      await installSyntheticImagingAssets({ assetDirectory: assets.imagingAssetDirectory, catalogDirectory: assets.imagingCatalogDirectory,
        assets: [{ assetId: 'synthetic-billing-radiograph', examCode: 'chest-radiograph' }, { assetId: 'synthetic-billing-ct', examCode: 'chest-ct-plain' }],
        matching: { codeSystem: 'http://snomed.info/sct', profiles: [{
          ageRange: [18, 90], assets: { 'chest-radiograph': 'synthetic-billing-radiograph', 'chest-ct-plain': 'synthetic-billing-ct' }, finding: 'negative',
          id: 'synthetic-billing-chest', indexConditionCodes: ['386661006'], label: '合成收费胸片', sex: 'female',
        }], ruleVersion: 1, schemaVersion: 1, sourceExamCodes: {}, uncoveredConditions: [] } })
      await installSyntheticPathologySlides({ assetDirectory: assets.pathologyAssetDirectory, catalogDirectory: assets.pathologyCatalogDirectory,
        slides: [{ assetId: 'synthetic-billing-slide' }] })
    }
    app = await startBrowserServer(webRoot, {
      ...assets,
      ...(options.patientRoot && { patientRoot: options.patientRoot }),
      extraEnabledModules: ['clinical-proposal'],
      activeReferenceReleaseId: 'investigation-e2e-v1', referenceDatabasePath,
      patientPersonaModel: 'synthetic-persona', syntheaProvider: new class extends StubSyntheaProvider {
        generated = 0
        override async generate() {
          const corpus = await super.generate()
          const generation = ++this.generated
          if (!allKinds && !options.codedWhiteBloodCellCount && !options.normalCardiovascularBaseline) return corpus
          return { ...corpus, sources: corpus.sources.map(source => {
            const raw = z.object({ entry: z.array(z.object({ resource: z.record(z.string(), z.unknown()) }).passthrough()) }).passthrough().parse(source.raw)
            if (options.normalCardiovascularBaseline) raw.entry = raw.entry.filter(entry => entry.resource.id !== 'pc')
            if (allKinds || options.codedWhiteBloodCellCount) {
              raw.entry.find(entry => entry.resource.id === 'iwtest')!.resource.valueQuantity = {
                code: '10*3/uL', system: 'http://unitsofmeasure.org', unit: '10*3/uL', value: 11.2,
              }
            }
            if (!allKinds) return { ...source, raw, hash: sourceArtifactHash(raw) }
            if (generation > 1) raw.entry.find(entry => entry.resource.resourceType === 'Patient')!.resource.name = [{ text: `合成收费患者${generation}` }]
            raw.entry.find(entry => entry.resource.id === 'ihtest')!.resource.valueQuantity = {
              code: 'g/dL', system: 'http://unitsofmeasure.org', unit: 'g/dL', value: 13.5,
            }
            raw.entry.push({ fullUrl: 'urn:uuid:synthetic-breast-procedure', resource: {
              code: { coding: [{ code: '392021009', display: '乳房肿块切除术', system: 'http://snomed.info/sct' }] },
              encounter: { reference: 'urn:uuid:prior-encounter' }, id: 'synthetic-breast-procedure',
              performedPeriod: { end: '2025-01-10T09:05:00+08:00', start: '2025-01-10T09:05:00+08:00' },
              resourceType: 'Procedure', status: 'completed', subject: { reference: 'urn:uuid:patient' },
            } })
            raw.entry.push({ fullUrl: 'urn:uuid:synthetic-breast-condition', resource: {
              code: { coding: [{ code: '254837009', display: '乳腺恶性肿瘤', system: 'http://snomed.info/sct' }] },
              encounter: { reference: 'urn:uuid:prior-encounter' }, id: 'synthetic-breast-condition',
              recordedDate: '2025-01-10T09:05:00+08:00', resourceType: 'Condition', subject: { reference: 'urn:uuid:patient' },
            } })
            if (pathologyBatch) raw.entry.push({ fullUrl: 'urn:uuid:synthetic-second-breast-procedure', resource: {
              code: { coding: [{ code: '392023007', display: '合成乳腺病灶切除术', system: 'http://snomed.info/sct' }] },
              encounter: { reference: 'urn:uuid:prior-encounter' }, id: 'synthetic-second-breast-procedure',
              performedPeriod: { end: '2025-02-10T09:05:00+08:00', start: '2025-02-10T09:05:00+08:00' },
              resourceType: 'Procedure', status: 'completed', subject: { reference: 'urn:uuid:patient' },
            } })
            for (const [name, code, valueCode] of [
              ['er', '85337-4', '10828004'], ['pr', '85339-0', '10828004'], ['her2', '85319-2', '260385009'],
              ['n', '21906-3', '1229973008'], ['t', '21905-5', '1228929004'],
            ]) raw.entry.push({ fullUrl: `urn:uuid:synthetic-breast-${name}`, resource: {
              code: { coding: [{ code, system: 'http://loinc.org' }] },
              effectiveDateTime: '2025-01-10T09:05:00+08:00', encounter: { reference: 'urn:uuid:prior-encounter' },
              id: `synthetic-breast-${name}`, resourceType: 'Observation', status: 'final', subject: { reference: 'urn:uuid:patient' },
              valueCodeableConcept: { coding: [{ code: valueCode, system: 'http://snomed.info/sct' }] },
            } })
            return { ...source, raw, hash: sourceArtifactHash(raw) }
          }) }
        }
      }(),
      chatCompletionsProvider: { completeJson: async input => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        expect(input.schemaName).toBe('patient_persona')
        return { model: input.model, content: JSON.stringify(persona) }
      } },
    })
    if (pathologyBatch) {
      const row = z.object({ config_json: z.string() }).parse(app.runtime.database.driver.prepare(
        "SELECT config_json FROM hospital_service_catalog WHERE service_id='pathology-breast-slide-consultation'",
      ).get())
      const original = z.object({ pathologyService: pathologyServiceSnapshotSchema }).parse(JSON.parse(row.config_json)).pathologyService
      const service = pathologyServiceSnapshotSchema.parse({ ...original, id: 'synthetic-pathology-second', code: 'SYN-PATH-SECOND', name: '合成第二病理会诊' })
      app.runtime.database.driver.prepare(`INSERT INTO hospital_service_catalog (workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json)
        VALUES ('workspace-demo', 'epoch-1', ?, ?, ?, ?, 1, 1, ?)`)
        .run(service.id, service.code, service.name, service.name, JSON.stringify({ pathologyService: service }))
    }
    const started = await startConsultationCase(app.runtime, app.password, app.origin)
    // 本院合成目录价只用于有限分页验收；正式申请与应收仍必须经医生工作流产生。
    for (const item of additionalLaboratoryItems) {
      const price = outpatientInvestigationPriceSchema.parse({
        id: `synthetic-e2e-pagination-${item.code}`, version: 1, priceFen: 800, currency: 'CNY', unit: '项目',
        source: 'synthetic-e2e-pagination-laboratory', effectiveOn: '2026-08-24',
      })
      const configured = app.runtime.database.driver.prepare(`UPDATE hospital_service_catalog
        SET config_json=json_set(config_json,'$.laboratoryService.outpatientBilling',json(?))
        WHERE json_extract(config_json,'$.laboratoryService.referenceConcept.code')=?`).run(JSON.stringify(price), item.code)
      expect(configured.changes).toBe(1)
    }
    if (allKinds) {
      for (const kind of ['imaging', 'pathology'] as const) {
        const response = await app.runtime.app.request(`/api/sim/v1/admin/${kind}-preparations`, {
          method: 'POST', headers: { 'content-type': 'application/json', cookie: started.adminCookie, origin: app.origin, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ input: { caseIds: [started.caseId] } }),
        })
        expect(response.status).toBe(200)
        const schema = kind === 'imaging' ? imagingPreparationBatchSchema : pathologyPreparationBatchSchema
        const prepared = commandResponseSchema(schema).parse(await response.json()).data.prepared[0]
        expect(prepared?.preparation?.exams.find(exam => exam.examCode === (kind === 'imaging' ? 'chest-radiograph' : 'breast-slide-consultation'))?.status).toBe('ready')
      }
    }
    const server = app
    return { ...server, ...assets, caseId: started.outpatientCaseId, async close() {
      try { await server.close() }
      finally { await rm(directory, { recursive: true, force: true }) }
    } }
  } catch (error) {
    try { await app?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
    throw error
  }
}

export async function openDoctorFirstVisit(page: Page, server: { origin: string; password: string }) {
  await page.goto(`${server.origin}/consultation`)
  await startDoctorFirstVisit(page, server.password)
}

export async function startDoctorFirstVisit(page: Page, password: string) {
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()
  const queueRail = page.getByRole('button', { name: /^候诊队列 ·/ })
  if (await queueRail.isVisible()) await queueRail.click()
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  if (await queueRail.isVisible()) await queueRail.click()
  await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
  if (await queueRail.isVisible()) await queueRail.click()
  await satisfyActiveInProgressOutpatientOrderPrerequisitesAndRefresh(page, new URL(page.url()).origin)
  await openWorkspaceTab(page, '检验检查')
}

export async function issueDoctorLaboratoryRequest(page: Page, item: { query: string; name: string; code: string; priceYuan?: string }) {
  const laboratory = page.getByRole('tabpanel', { name: /^检验/ })
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill(item.query)
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: `选择 ${item.name} ${item.code}`, exact: true }).click()
  await expect(composer.getByText('门诊价格', { exact: true })).toBeVisible()
  await expect(composer.getByText(`¥${item.priceYuan ?? '8.00'} / 项目 × 1`, { exact: true })).toBeVisible()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(composer).toHaveCount(0)
  const pending = laboratory.getByRole('region', { name: '待签批检验项目', exact: true })
  await expect(pending.getByText(`本院门诊价格：¥${item.priceYuan ?? '8.00'} / 项目 · 数量 1`, { exact: true })).toBeVisible()
  const signResponse = await signChangesetInWorkspace(page, { onlyGroupLabels: ['检验申请'] })
  const [id] = await extractIssuedInvestigationRequestIds(signResponse, 'laboratory')
  if (id === undefined) throw new Error('Expected the original laboratory request identity')
  await expect(laboratory.getByRole('region', { name: '申请收费信息', exact: true }).getByText('待缴费', { exact: true })).toBeVisible()
  return id
}

export async function readDoctorBillingCase(page: Page, server: { origin: string; caseId: string }) {
  const response = await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${server.caseId}`, { maxRetries: 1 })
  expect(response.status()).toBe(200)
  return doctorCaseDetailSchema.parse(await response.json())
}

export async function issueDoctorImagingOrPathologyRequest(page: Page, kind: 'imaging' | 'pathology', chestCt = false) {
  const imaging = kind === 'imaging'
  await openWorkspaceTab(page, '检验检查')
  await page.getByRole('tab', { name: imaging ? /^放射检查/ : /^病理会诊/ }).click()
  await page.getByRole('button', { name: imaging ? '添加放射检查' : '添加病理会诊', exact: true }).click()
  const composer = page.getByRole('dialog', { name: imaging ? '选择放射检查' : '选择病理会诊', exact: true })
  await composer.getByRole('button', { name: imaging ? (chestCt ? /^胸部 CT 平扫/ : /^胸片/) : /^乳腺切片病理会诊/ }).click()
  await composer.getByLabel(imaging ? '检查指征' : '会诊目的', { exact: true }).fill(imaging ? '咳嗽两周，合成收费验证。' : '复核既往手术切片，合成收费验证。')
  await composer.getByRole('button', { name: imaging ? '加入放射检查' : '加入病理会诊', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(composer).toHaveCount(0)
  const pending = page.getByRole('region', { name: imaging ? '待签批放射检查' : '待签批病理会诊', exact: true })
  if (chestCt) await expect(pending.getByText('胸部 CT 平扫', { exact: true })).toBeVisible()
  else await expect(pending.getByText(imaging ? '本院门诊价格：¥80.00 / 次检查 · 数量 1' : '本院门诊价格：¥200.00 / 次会诊 · 数量 1', { exact: true })).toBeVisible()
  const signResponse = await signChangesetInWorkspace(page, { onlyGroupLabels: [imaging ? '放射检查' : '病理会诊'] })
  const [id] = await extractIssuedInvestigationRequestIds(signResponse, kind)
  if (id === undefined) throw new Error('Expected the original investigation request identity')
  await expect(page.getByRole('region', { name: '申请收费信息', exact: true }).getByText('待缴费', { exact: true })).toBeVisible()
  return id
}
