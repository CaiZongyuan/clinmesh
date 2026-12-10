import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { confirmDoctorPreparationResponseSchema } from '@clinmesh/contracts/doctor-recommendations'
import { sourceArtifactHash } from '../../server/src/modules/case-simulation/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { test as base, expect } from './fixtures.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import { collectOutpatientInvestigation } from './outpatient-investigation-payment.fixture.ts'
import {
  satisfyOutpatientOrderPrerequisitesAndRefresh,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'
import { expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'

const test = base.extend<{ investigationCase: Awaited<ReturnType<typeof startConsultationCase>> }>({
  browserApp: async ({ webRoot }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-investigation-e2e-'))
    try {
      const referenceDatabasePath = await createInvestigationReferenceDatabase(directory)
      const app = await startBrowserServer(webRoot, {
        activeReferenceReleaseId: 'investigation-e2e-v1', referenceDatabasePath,
        patientPersonaModel: 'synthetic-persona', syntheaProvider: new class extends StubSyntheaProvider {
          override async generate() {
            const corpus = await super.generate()
            const sources = corpus.sources.map(source => {
              const raw = z.object({ entry: z.array(z.object({ resource: z.record(z.string(), z.unknown()) }).passthrough()) }).passthrough().parse(source.raw)
              raw.entry.find(entry => entry.resource.id === 'iwtest')!.resource.valueQuantity = {
                code: '10*3/uL', system: 'http://unitsofmeasure.org', unit: '10*3/uL', value: 11.2,
              }
              raw.entry.find(entry => entry.resource.id === 'ihtest')!.resource.valueQuantity = {
                code: 'g/dL', system: 'http://unitsofmeasure.org', unit: 'g/dL', value: 13.5,
              }
              return { ...source, raw, hash: sourceArtifactHash(raw) }
            })
            return { ...corpus, sources }
          }
        }(),
        chatCompletionsProvider: { completeJson: async input => {
          const quality = stubOutpatientQualityChatPayload(input)
          if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
          expect(input.schemaName).toBe('patient_persona')
          return { model: input.model, content: JSON.stringify(persona) }
        } },
      })
      try {
        // 本场景验证临床真值不兼容；其独立合成项目先配置有效门诊价，避免被缺价门禁提前拦截。
        const priced = app.runtime.database.driver.prepare(`UPDATE hospital_service_catalog
          SET config_json = json_set(config_json, '$.laboratoryService.outpatientBilling', json(?))
          WHERE json_extract(config_json, '$.laboratoryService.referenceConcept.code') = '0101901A'`).run(JSON.stringify({
          id: 'synthetic-e2e-incompatible-laboratory-price', version: 1, priceFen: 800, currency: 'CNY', unit: '项目',
          source: 'synthetic-e2e-incompatible-laboratory', effectiveOn: '2026-08-24',
        }))
        expect(priced.changes).toBe(1)
        await use(app)
      }
      finally { await app.close() }
    } finally { await rm(directory, { force: true, recursive: true }) }
  },
  investigationCase: async ({ browserApp }, use) => {
    await use(await startConsultationCase(browserApp.runtime, browserApp.password, browserApp.origin))
  },
})

test('keeps manual laboratory drafts across reload, recovers partial success after logout from the original receipt and retries only the reviewed failure', async ({ page, browserApp, investigationCase }) => {
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
  await openWorkspaceTab(page, '检验检查')
  const laboratory = page.getByRole('tabpanel', { name: /^检验 \d+$/ })
  const pending = laboratory.getByRole('region', { name: '待开具检验', exact: true })
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)).json())
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  for (const item of [{ query: '白细胞', name: '合成白细胞计数', code: '0100101A' }, { query: '血红蛋白', name: '合成血红蛋白', code: '0100501A' }]) {
    await composer.getByLabel('搜索检验目录', { exact: true }).fill(item.query)
    await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
    await composer.getByRole('button', { name: `选择 ${item.name} ${item.code}`, exact: true }).click()
    await composer.getByRole('button', { name: '加入检验', exact: true }).click()
    await expect(composer).toBeVisible()
  }
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(pending.getByRole('checkbox')).toHaveCount(2)
  expect((await readCase()).laboratoryRequests?.draft).toBeUndefined()
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.getByRole('checkbox')).toHaveCount(2)
  // 固定合成价目在选择后变化，正式结果仍通过 HTTP 及页面回读。
  const changed = browserApp.runtime.database.driver.prepare(`UPDATE hospital_service_catalog SET version=version+1,
    config_json=json_set(config_json, '$.laboratoryService.version', version+1,
      '$.laboratoryService.outpatientBilling.version', 2, '$.laboratoryService.outpatientBilling.priceFen', 900)
    WHERE name_zh='合成血红蛋白'`).run()
  expect(changed.changes).toBe(1)
  const posts: Array<{ key: string | undefined; body: unknown }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/recommendations/laboratory/actions/confirm')) {
      posts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })
  await page.route('**/recommendations/laboratory/actions/confirm', async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    await route.abort('failed')
  }, { times: 1 })
  await pending.getByRole('button', { name: '开具选中项目（2）', exact: true }).click()
  // 原意图在 POST 完成前即保存；须等丢响应已处理、恢复可操作，再回读正式申请。
  await expect(pending.getByRole('button', { name: '恢复原开立', exact: true })).toBeEnabled()
  expect((await readCase()).laboratoryRequests?.requests).toHaveLength(1)
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  const recovered = page.waitForResponse(response => response.url().includes('/recommendations/laboratory/confirmations/'))
  await pending.getByRole('button', { name: '恢复原开立', exact: true }).click()
  const receipt = confirmDoctorPreparationResponseSchema.parse(await (await recovered).json())
  expect(receipt.data.results?.map(item => item.status)).toEqual(['succeeded', 'failed'])
  expect(posts).toHaveLength(1)
  expect((await recovered).url()).toContain(posts[0]!.key!)
  await expect(pending.getByText('成功 1 项，失败 1 项。失败输入已保留。', { exact: true })).toBeVisible()
  await expect(pending.getByRole('checkbox')).toHaveCount(1)
  await expect(pending.getByRole('checkbox', { name: '选择合成血红蛋白', exact: true })).toBeChecked()
  await pending.getByRole('button', { name: '添加检验', exact: true }).click()
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('血红蛋白')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成血红蛋白 0100501A', exact: true }).click()
  await expect(composer.getByText('¥9.00 / 项目 × 1', { exact: true })).toBeVisible()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(pending.getByRole('checkbox')).toHaveCount(1)
  await pending.getByRole('button', { name: '开具选中项目（1）', exact: true }).click()
  await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(2)
  expect(posts).toHaveLength(2)
  expect(posts[1]!.key).not.toBe(posts[0]!.key)
  const after = await readCase()
  expect(after.laboratoryRequests?.requests.every(item => item.status === 'issued')).toBe(true)
  expect(new Set(after.laboratoryRequests?.requests.map(item => item.billing?.chargeItemId)).size).toBe(2)
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  expect((await readCase()).laboratoryRequests?.requests).toHaveLength(2)
})

test('keeps an unknown laboratory confirmation recoverable after logout without retaining unsubmitted drafts or issuing again', async ({ page, browserApp, investigationCase }) => {
  const signIn = async () => {
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }
  await page.goto(`${browserApp.origin}/consultation`)
  await signIn()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
  await openWorkspaceTab(page, '检验检查')
  const pending = page.getByRole('region', { name: '待开具检验', exact: true })
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)).json())
  await pending.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  for (const item of [{ query: '白细胞', name: '合成白细胞计数', code: '0100101A' }, { query: '血红蛋白', name: '合成血红蛋白', code: '0100501A' }]) {
    await composer.getByLabel('搜索检验目录', { exact: true }).fill(item.query)
    await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
    await composer.getByRole('button', { name: `选择 ${item.name} ${item.code}`, exact: true }).click()
    await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  }
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await pending.getByRole('checkbox', { name: '选择合成血红蛋白', exact: true }).click()
  const posts: Array<{ key: string | undefined }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/recommendations/laboratory/actions/confirm')) {
      posts.push({ key: request.headers()['idempotency-key'] })
    }
  })
  await page.route('**/recommendations/laboratory/actions/confirm', async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    await route.abort('failed')
  }, { times: 1 })
  await pending.getByRole('button', { name: '开具选中项目（1）', exact: true }).click()
  await expect(pending.getByRole('button', { name: '恢复原开立', exact: true })).toBeEnabled()
  const original = (await readCase()).laboratoryRequests!.requests
  expect(original).toHaveLength(1)

  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await signIn()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  const recovered = page.waitForResponse(response => response.url().includes('/recommendations/laboratory/confirmations/'))
  await pending.getByRole('button', { name: '恢复原开立', exact: true }).click()
  const response = await recovered
  expect(response.status()).toBe(200)
  const result = confirmDoctorPreparationResponseSchema.parse(await response.json()).data
  expect(result.recordIds).toEqual([original[0]!.id])
  expect(result.results?.map(item => item.status)).toEqual(['succeeded'])
  expect(posts).toHaveLength(1)
  expect(response.url()).toContain(posts[0]!.key!)
  await expect(pending.getByRole('status', { name: '本次开立结果', exact: true })).toContainText('成功 1 项，失败 0 项')
  await expect(pending.getByRole('button', { name: '恢复原开立', exact: true })).toHaveCount(0)
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  await expect(pending.getByRole('button', { name: '恢复原开立', exact: true })).toHaveCount(0)
  expect((await readCase()).laboratoryRequests?.requests.map(item => ({ id: item.id, chargeItemId: item.billing?.chargeItemId })))
    .toEqual(original.map(item => ({ id: item.id, chargeItemId: item.billing?.chargeItemId })))
  expect(posts).toHaveLength(1)
})

test('releases a rejected stale encounter intent and confirms the retained laboratory draft after refresh', async ({ page, browserApp, investigationCase }) => {
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
  await openWorkspaceTab(page, '检验检查')
  const laboratory = page.getByRole('tabpanel', { name: /^检验 \d+$/ })
  const pending = laboratory.getByRole('region', { name: '待开具检验', exact: true })
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()

  const casePath = `/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(`${browserApp.origin}${casePath}`)).json())
  const current = await readCase()
  expect(Number(current.encounter!.versionId)).toBeGreaterThan(1)
  const staleVersion = String(Number(current.encounter!.versionId) - 1)
  let stale = true
  // 只投影病例读取为旧版本；确认和回执查询始终走真实服务端。
  await page.route(`${browserApp.origin}${casePath}`, async route => {
    const response = await route.fetch()
    const detail = doctorCaseDetailSchema.parse(await response.json())
    await route.fulfill({ response, json: stale ? { ...detail, encounter: { ...detail.encounter, versionId: staleVersion } } : detail })
  })
  const posts: Array<{ key: string | undefined; body: unknown }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `${casePath}/recommendations/laboratory/actions/confirm`) {
      posts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })
  try {
    await page.reload()
    await openWorkspaceTab(page, '检验检查')
    const rejection = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `${casePath}/recommendations/laboratory/actions/confirm`)
    await pending.getByRole('button', { name: '开具选中项目（1）', exact: true }).click()
    const rejected = await rejection
    expect(rejected.status()).toBe(409)
    expect(await rejected.json()).toMatchObject({ error: { code: 'EXPECTED_VERSION_CONFLICT' } })
    await expect(pending.getByRole('button', { name: '恢复原开立', exact: true })).toHaveCount(0)
    await expect(pending.getByRole('button', { name: '开具选中项目（1）', exact: true })).toBeEnabled()
    expect((await readCase()).laboratoryRequests?.requests ?? []).toHaveLength(0)
    expect(posts).toHaveLength(1)
    const absent = await page.request.get(`${browserApp.origin}${casePath}/recommendations/laboratory/confirmations/${posts[0]!.key!}`)
    expect(absent.status()).toBe(404)
    expect(await absent.json()).toMatchObject({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND' } })

    stale = false
    await page.reload()
    await openWorkspaceTab(page, '检验检查')
    await expect(pending.getByRole('checkbox', { name: '选择合成白细胞计数', exact: true })).toBeChecked()
    const accepted = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `${casePath}/recommendations/laboratory/actions/confirm`)
    await pending.getByRole('button', { name: '开具选中项目（1）', exact: true }).click()
    expect((await accepted).status()).toBe(200)
    await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(1)
    expect(posts).toHaveLength(2)
    expect(posts[0]?.body).toMatchObject({ expectedVersions: { [`Encounter/${current.encounter!.id}`]: staleVersion } })
    expect(posts[1]?.body).toMatchObject({ expectedVersions: { [`Encounter/${current.encounter!.id}`]: current.encounter!.versionId } })
    expect(posts[1]?.key).not.toBe(posts[0]?.key)
    expect((await readCase()).laboratoryRequests?.requests[0]?.billing?.chargeItemId).toBeTruthy()
    await expect(pending.getByRole('checkbox')).toHaveCount(0)
  } finally { await page.unrouteAll({ behavior: 'wait' }) }
})

test('a doctor cancels an incompatible laboratory request after reviewing its failure through the real server', async ({ page, browserApp, investigationCase }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()

  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
  await openWorkspaceTab(page, '检验检查')
  const laboratory = page.getByRole('tabpanel', { name: /^检验 \d+$/ })
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)).json())
  // 弹窗合同：目录选择与适应证确认在「选择检验项目」弹窗内完成，加入后保留同窗连续选择，关闭后在统一待开清单确认。
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('不兼容')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成不兼容检验 0101901A', exact: true }).click()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('checkbox')).toHaveCount(1)
  const issueResponse = page.waitForResponse(response => response.url().endsWith('/recommendations/laboratory/actions/confirm'))
  await laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('button', { name: /^开具选中项目/ }).click()
  const issuedResponse = await issueResponse
  expect(issuedResponse.status()).toBe(200)
  const issuedId = confirmDoctorPreparationResponseSchema.parse(await issuedResponse.json()).data.recordIds[0]
  if (issuedId === undefined) throw new Error('Expected the issued laboratory request identity')
  const original = (await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)
  expect(original?.billing).toBeDefined()
  await collectOutpatientInvestigation(browserApp, { caseId: investigationCase.outpatientCaseId,
    category: 'laboratory', chargeItemId: original!.billing!.chargeItemId })
  await browserApp.runtime.dispatchPending()
  const detail = laboratory.getByRole('region', { name: '申请详情', exact: true })
  await expect(detail.getByText('该病例的合成检验真值与申请的结果定义或单位不兼容，无法生成结果。请取消此申请。', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: /重试结果生成/ })).toHaveCount(0)
  const list = laboratory.getByRole('region', { name: '申请列表', exact: true })
  // 未出结果的申请在首屏未完成清单中，行内只给当前允许的取消。
  const pending = page.getByRole('region', { name: '未完成 1 项', exact: true })
  await expect(pending).toContainText('未出结果')
  await expect(pending.getByRole('button', { name: '重试：合成不兼容检验', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^集中(取消|重试)申请$/ })).toHaveCount(0)
  await pending.getByRole('button', { name: '取消申请：合成不兼容检验', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '取消申请核对', exact: true })
  await expect(confirmation.getByRole('article')).toContainText('未取得结果 · 取消原因：不再需要')
  const failed = (await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)
  expect(failed?.status).toBe('generation-failed')
  expect(failed?.generationError?.code).toBe('INVESTIGATION_TRUTH_INCOMPATIBLE')
  expect(failed?.report).toBeUndefined()
  const cancelResponse = page.waitForResponse(response => response.url().endsWith(`/${issuedId}/actions/cancel`))
  await confirmation.getByRole('button', { name: '确认取消申请', exact: true }).click()
  expect((await cancelResponse).status()).toBe(200)
  await expect(confirmation).toHaveCount(0)
  await expect(page.getByRole('region', { name: '取消申请结果', exact: true })).toHaveText('取消 合成不兼容检验：办理成功')
  await expect(list.getByRole('button', { name: '合成不兼容检验 已取消', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect((await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)?.status).toBe('cancelled')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByText('已取消', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: /取消检验申请|重试结果生成/ })).toHaveCount(0)
})

test('keeps the current category when another category finishes issuing a request', async ({ page, browserApp, investigationCase }) => {
  let resumeIssue: () => void = () => undefined
  let issueStarted: () => void = () => undefined
  const waitingForIssue = new Promise<void>(resolve => { issueStarted = resolve })
  const issueGate = new Promise<void>(resolve => { resumeIssue = resolve })
  await page.route('**/recommendations/laboratory/actions/confirm', async route => {
    issueStarted()
    await issueGate
    await route.continue()
  })
  try {
    await page.goto(`${browserApp.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
    await openWorkspaceTab(page, '检验检查')
    const laboratory = page.getByRole('tabpanel', { name: /^检验 \d+$/ })
    // 弹窗合同：先在弹窗内加入检验草稿，再发起开具并用路由闸门挂起请求。
    await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
    const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
    await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
    await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
    await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
    await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('checkbox')).toHaveCount(1)
    const issueResponse = page.waitForResponse(response => response.url().endsWith('/recommendations/laboratory/actions/confirm'))
    await laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('button', { name: /^开具选中项目/ }).click()
    await waitingForIssue
    const radiologyTab = page.getByRole('tab', { name: '放射检查 0', exact: true })
    await radiologyTab.click()
    await page.getByRole('button', { name: '添加放射检查', exact: true }).click()
    const imagingComposer = page.getByRole('dialog', { name: '选择放射检查', exact: true })
    await imagingComposer.getByLabel('搜索放射目录', { exact: true }).fill('保留当前放射检索')
    resumeIssue()
    expect((await issueResponse).status()).toBe(200)
    // 他类申请确认完成只刷新病例：当前弹窗保持打开、未保存输入保留、页签不切换（弹窗打开时背景 aria-hidden）。
    await expect(imagingComposer).toBeVisible()
    await expect(page.getByRole('tab', { name: '放射检查 0', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await expect(imagingComposer.getByLabel('搜索放射目录', { exact: true })).toHaveValue('保留当前放射检索')
    await imagingComposer.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('tab', { name: '放射检查 0', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('region', { name: '待开具放射检查', exact: true })).toBeVisible()
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)
    expect(doctorCaseDetailSchema.parse(await response.json()).laboratoryRequests?.requests).toHaveLength(1)
    await page.getByRole('tab', { name: '检验 1', exact: true }).click()
    await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: /^合成白细胞计数 / })).toHaveAttribute('aria-pressed', 'true')
  } finally {
    resumeIssue()
  }
})

for (const width of [1280, 390]) test(`a doctor issues, reads, adds and restores laboratory requests through the real server at ${width}px`, async ({ page, browserApp, investigationCase }) => {
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setViewportSize({ width, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()

  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, browserApp.origin, investigationCase.outpatientCaseId)
  await openWorkspaceTab(page, '检验检查')
  const laboratory = page.getByRole('tabpanel', { name: /^检验 \d+$/ })
  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  expect((await readCase()).laboratoryRequests?.requests ?? []).toEqual([])
  const entry = laboratory.locator('[data-order-entry]')
  await expect(laboratory.getByRole('button', { name: '添加检验', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await expect(entry.getByRole('button', { name: '开具检验申请', exact: true })).toHaveCount(0)
  // 弹窗合同：目录检索、选中与适应证确认都在「选择检验项目」弹窗内完成。
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('不存在项目')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await expect(composer.getByText('没有匹配记录', { exact: true })).toBeVisible()
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
  // 确认前弹窗先给出标本、报告结构等定义，适应证自动取首个允许值。
  await expect(composer.getByRole('definition').filter({ hasText: /^全血$/ })).toBeVisible()
  await expect(composer.getByText('1 项指标', { exact: true })).toBeVisible()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(laboratory.getByRole('checkbox', { name: '选择合成白细胞计数', exact: true })).toBeChecked()

  await page.getByRole('tab', { name: '放射检查 0', exact: true }).click()
  await expect(page.getByRole('button', { name: '添加放射检查', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: '病理会诊 0', exact: true }).click()
  await page.getByRole('button', { name: '添加病理会诊', exact: true }).click()
  const pathologyComposer = page.getByRole('dialog', { name: '选择病理会诊', exact: true })
  await expect(pathologyComposer.getByLabel('搜索病理目录', { exact: true })).toBeVisible()
  // 病例没有可送检的既往手术，弹窗内目录行禁用并给出提示。
  await expect(pathologyComposer.getByText('无可送检的既往手术', { exact: true }).first()).toBeVisible()
  await pathologyComposer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('tab', { name: '检验 0', exact: true }).click()
  await expect(laboratory.getByRole('checkbox', { name: '选择合成白细胞计数', exact: true })).toBeChecked()
  const issueResponse = page.waitForResponse(response => response.url().endsWith('/recommendations/laboratory/actions/confirm'))
  await laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('button', { name: /^开具选中项目/ }).click()
  const issuedResponse = await issueResponse
  expect(issuedResponse.status()).toBe(200)
  const issuedId = confirmDoctorPreparationResponseSchema.parse(await issuedResponse.json()).data.recordIds[0]
  if (issuedId === undefined) throw new Error('Expected the issued laboratory request identity')
  await expect(page.getByRole('tab', { name: '检验 1', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true })).toBeVisible()
  const detail = laboratory.getByRole('region', { name: '申请详情', exact: true })
  await expect(detail.getByRole('heading', { name: '合成白细胞计数', exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: /检验报告/ })).toHaveCount(0)
  // 开具后入口恢复空态，等待下一次添加。
  await expect(laboratory.getByRole('button', { name: '添加检验', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.requests[0]?.id).toBe(issuedId)

  const first = (await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)
  expect(first?.billing).toBeDefined()
  await collectOutpatientInvestigation(browserApp, { caseId: investigationCase.outpatientCaseId,
    category: 'laboratory', chargeItemId: first!.billing!.chargeItemId })
  await browserApp.runtime.dispatchPending()
  // 报告回来后首屏为待阅清单，开单区收为一行；页面行只标轻重，不显示指标数值。
  const reports = page.getByRole('region', { name: '待阅报告 1 份', exact: true })
  await expect(reports).toBeVisible()
  const reportRow = reports.getByRole('listitem').filter({ hasText: '合成白细胞计数' })
  await expect(reportRow).toContainText('异常 1 项')
  await expect(reportRow).not.toContainText('11.2')
  const ordering = page.getByRole('button', { name: /^(继续开单|收起开单区)/ })
  await expect(ordering).toHaveAttribute('aria-expanded', 'false')
  await expect(detail).toBeHidden()
  await reportRow.getByRole('button', { name: '阅读：合成白细胞计数', exact: true }).click()
  const reader = page.getByRole('dialog', { name: '报告阅读与已阅确认', exact: true })
  await expect(reader.getByRole('article', { name: '当前报告全文', exact: true }).getByRole('heading', { name: '合成白细胞计数', exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('11.2', { exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('×10^9/L', { exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('偏高', { exact: true })).toBeVisible()
  await reader.getByRole('checkbox', { name: '选择已阅：合成白细胞计数', exact: true }).check()
  await reader.getByRole('button', { name: '核对选中报告', exact: true }).click()
  const review = page.getByRole('dialog', { name: '报告已阅核对', exact: true })
  await review.getByRole('button', { name: '确认选中报告已阅', exact: true }).click()
  await expect(page.getByRole('region', { name: '报告已阅逐项结果', exact: true })).toContainText('成功 1/1')
  await page.getByRole('button', { name: '关闭阅读窗口', exact: true }).click()
  await expect(page.getByRole('region', { name: '报告已全部阅', exact: true })).toContainText('已阅 1/1')
  await ordering.click()
  await expect(ordering).toHaveAttribute('aria-expanded', 'true')
  await expect(detail.getByRole('heading', { name: '合成白细胞计数 · 检验报告', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.requests[0]?.report?.acknowledgement).toBeDefined()

  const addition = laboratory.locator('[data-order-entry]')
  // 再次添加同样经弹窗完成。
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const additionComposer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await additionComposer.getByLabel('搜索检验目录', { exact: true }).fill('血红蛋白')
  await additionComposer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await additionComposer.getByRole('button', { name: '选择 合成血红蛋白 0100501A', exact: true }).click()
  await additionComposer.getByRole('button', { name: '加入检验', exact: true }).click()
  await additionComposer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(laboratory.getByRole('checkbox', { name: '选择合成血红蛋白', exact: true })).toBeChecked()
  await expect(addition.getByRole('button', { name: '开具检验申请', exact: true })).toHaveCount(0)
  await expect(addition).toBeVisible()
  const issueSelected = laboratory.getByRole('region', { name: '待开具检验', exact: true }).getByRole('button', { name: /^开具选中项目/ })
  await issueSelected.scrollIntoViewIfNeeded()
  await expect(issueSelected).toBeInViewport()
  await issueSelected.click()
  await expect(page.getByRole('tab', { name: '检验 2', exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: '合成血红蛋白', exact: true })).toBeVisible()
  const second = (await readCase()).laboratoryRequests?.requests.find(request => request.id !== issuedId)
  expect(second?.billing).toBeDefined()
  await collectOutpatientInvestigation(browserApp, { caseId: investigationCase.outpatientCaseId,
    category: 'laboratory', chargeItemId: second!.billing!.chargeItemId })
  await browserApp.runtime.dispatchPending()
  await expect(detail.getByRole('table').getByText('135', { exact: true })).toBeVisible()
  await expect(detail.getByRole('table').getByText('g/L', { exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: '合成白细胞计数 医生已阅', exact: true })).toBeVisible()

  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(page.getByRole('region', { name: '待阅报告 1 份', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true })).toBeHidden()
  await page.getByRole('button', { name: /^继续开单/ }).click()
  await expect(page.getByRole('tab', { name: '检验 2', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('button', { name: '添加检验', exact: true })).toBeVisible()
  const requests = (await readCase()).laboratoryRequests?.requests
  expect(requests).toHaveLength(2)
  expect(requests?.find(request => request.id === issuedId)?.status).toBe('acknowledged')
  expect(requests?.find(request => request.id !== issuedId)?.status).toBe('reported')

  await page.goto(`${browserApp.origin}/settings`)
  await page.getByRole('main').getByRole('button', { name: '暗色', exact: true }).click()
  await page.getByRole('button', { name: 'English', exact: true }).click()
  for (const fontSize of ['Standard', 'Larger', 'Large']) {
    await page.getByRole('button', { name: fontSize, exact: true }).click()
    await page.goto(`${browserApp.origin}/consultation`)
    await openWorkspaceTab(page, 'Investigations')
    const englishReports = page.getByRole('region', { name: 'Unread reports: 1', exact: true })
    await expect(englishReports).toBeVisible()
    await englishReports.getByRole('button', { name: 'Read: 合成血红蛋白', exact: true }).click()
    const englishReader = page.getByRole('dialog', { name: 'Read and acknowledge reports', exact: true })
    await expect(englishReader.getByRole('table').getByText('135', { exact: true })).toBeVisible()
    const acknowledgement = englishReader.getByRole('checkbox', { name: 'Select acknowledgement: 合成血红蛋白', exact: true })
    await expect(acknowledgement).toBeEnabled()
    await acknowledgement.scrollIntoViewIfNeeded()
    await expect(acknowledgement).toBeInViewport()
    await expect(englishReader.getByRole('button', { name: 'Close reading window', exact: true })).toBeInViewport()
    await englishReader.getByRole('button', { name: 'Close reading window', exact: true }).click()
    expect((await readCase()).laboratoryRequests?.requests.find(request => request.id !== issuedId)?.status).toBe('reported')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.goto(`${browserApp.origin}/settings`)
  }
  expect(pageErrors).toEqual([])
})
