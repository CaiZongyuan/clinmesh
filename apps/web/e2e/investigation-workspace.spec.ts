import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewClinicalChangesetSignResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { sourceArtifactHash } from '../../server/src/modules/case-simulation/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../../server/src/modules/clinical-proposal/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { test as base, expect } from './fixtures.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import { collectOutpatientInvestigation } from './outpatient-investigation-payment.fixture.ts'
import {
  extractIssuedInvestigationRequestIds,
  satisfyOutpatientOrderPrerequisitesAndRefresh,
  signChangesetInWorkspace,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'
import { expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

const test = base.extend<{ investigationCase: Awaited<ReturnType<typeof startConsultationCase>> }>({
  browserApp: async ({ webRoot }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-investigation-e2e-'))
    try {
      const referenceDatabasePath = await createInvestigationReferenceDatabase(directory)
      const app = await startBrowserServer(webRoot, {
        activeReferenceReleaseId: 'investigation-e2e-v1',
        extraEnabledModules: ['clinical-proposal'],
        referenceDatabasePath,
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

test('keeps single-track laboratory drafts across reload and logout, then signs both items with updated catalog pricing', async ({ page, browserApp, investigationCase }) => {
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
  const laboratory = page.getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
  const pending = laboratory.getByRole('region', { name: '待签批检验项目', exact: true })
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
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '检验 2', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.draft).toBeUndefined()
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  // 退出并重新登录后服务端待签批变更仍完整保留
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)

  // 固定合成价目在选择后变化，签批时由服务端读取最新有效价目并计费
  const changed = browserApp.runtime.database.driver.prepare(`UPDATE hospital_service_catalog SET version=version+1,
    config_json=json_set(config_json, '$.laboratoryService.version', version+1,
      '$.laboratoryService.outpatientBilling.version', 2, '$.laboratoryService.outpatientBilling.priceFen', 900)
    WHERE name_zh='合成血红蛋白'`).run()
  expect(changed.changes).toBe(1)

  const signPosts: Array<{ key: string | undefined; body: unknown }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(2)
  expect(signPosts).toHaveLength(1)
  const after = await readCase()
  expect(after.laboratoryRequests?.requests.every(item => item.status === 'issued')).toBe(true)
  expect(new Set(after.laboratoryRequests?.requests.map(item => item.billing?.chargeItemId)).size).toBe(2)
  expect(after.laboratoryRequests?.requests.some(item => item.billing?.remainingFen === 900)).toBe(true)

  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '检验', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.requests).toHaveLength(2)
})

test('does not duplicate a laboratory request when the sign response is dropped before logout and re-login', async ({ page, browserApp, investigationCase }) => {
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
  const pending = page.getByRole('region', { name: '待签批检验项目', exact: true })
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)).json())
  await pending.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)

  const signPosts: Array<{ key: string | undefined }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'] })
    }
  })
  let dropped = false
  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    dropped = true
    await route.abort('failed')
  }, { times: 1 })

  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await signBar.getByRole('button', { name: '签批 (1)', exact: true }).click()
  const inlineConfirm = signBar.getByRole('button', { name: '确认签批', exact: true })
  const summaryDialog = page.getByRole('alertdialog', { name: /^签批确认（/ })
  await expect(inlineConfirm.or(summaryDialog)).toBeVisible()
  if (await summaryDialog.isVisible()) {
    await summaryDialog.getByRole('button', { name: '确认签批', exact: true }).click()
  } else {
    await inlineConfirm.click()
  }
  await expect.poll(() => dropped).toBe(true)
  const original = (await readCase()).laboratoryRequests!.requests
  expect(original).toHaveLength(1)

  await page.unroute('**/api/his/v1/clinical-changesets/actions/sign')
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await signIn()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await openWorkspaceTab(page, '检验检查')
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
  await expect(signBar).toHaveCount(0)
  expect((await readCase()).laboratoryRequests?.requests.map(item => ({ id: item.id, chargeItemId: item.billing?.chargeItemId })))
    .toEqual(original.map(item => ({ id: item.id, chargeItemId: item.billing?.chargeItemId })))
  expect(signPosts).toHaveLength(1)
})

test('recovers a failed laboratory changeset group after encounter version drift (409) via return-to-draft and signs cleanly', async ({ page, browserApp, investigationCase }) => {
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
  const laboratory = page.getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
  const pending = laboratory.getByRole('region', { name: '待签批检验项目', exact: true })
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
  expect(Number(current.encounter.versionId)).toBeGreaterThan(1)
  const staleVersion = String(Number(current.encounter.versionId) - 1)
  let injectStale = true

  await page.route('**/api/his/v1/clinical-changesets/actions/preview-sign', async route => {
    const response = await route.fetch()
    if (!injectStale) return route.fulfill({ response })
    injectStale = false
    const body = await response.json() as { expectedVersions: Record<string, string> }
    return route.fulfill({
      response,
      json: {
        ...body,
        expectedVersions: {
          ...body.expectedVersions,
          [`Encounter/${current.encounter.id}`]: staleVersion,
        },
      },
    })
  })

  const signPosts: Array<{ key: string | undefined; body: unknown }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })

  try {
    const firstSign = await signChangesetInWorkspace(page, { expectedGroups: 1, expectSuccess: false })
    expect(firstSign.status()).toBe(409)
    expect(await firstSign.json()).toMatchObject({ error: { code: 'EXPECTED_VERSION_CONFLICT' } })
    expect((await readCase()).laboratoryRequests?.requests ?? []).toHaveLength(0)

    const recoveryPanel = page.locator('[data-changeset-recovery-panel]')
    await expect(recoveryPanel).toBeVisible()
    await expect(recoveryPanel.getByText('签批失败', { exact: true })).toBeVisible()

    // 刷新页面后恢复面板仍存在；点击「回到草稿」调用 recover(return-to-draft) 恢复待签批检验行
    await page.reload()
    await openWorkspaceTab(page, '检验检查')
    await expect(recoveryPanel).toBeVisible()
    const recoverResp = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/recover')
    await recoveryPanel.getByRole('button', { name: '回到草稿', exact: true }).click()
    expect((await recoverResp).status()).toBe(200)
    await expect(recoveryPanel).toHaveCount(0)
    await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
    await expect(pending.getByText('合成白细胞计数', { exact: true })).toBeVisible()

    const secondSign = await signChangesetInWorkspace(page, { expectedGroups: 1 })
    const issuedIds = await extractIssuedInvestigationRequestIds(secondSign, 'laboratory')
    expect(issuedIds).toHaveLength(1)
    await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(1)
    expect(signPosts).toHaveLength(2)
    expect(signPosts[0]?.body).toMatchObject({ input: { expectedVersions: { [`Encounter/${current.encounter.id}`]: staleVersion } } })
    expect(signPosts[1]?.body).toMatchObject({ input: { expectedVersions: { [`Encounter/${current.encounter.id}`]: current.encounter.versionId } } })
    expect(signPosts[1]?.key).not.toBe(signPosts[0]?.key)
    expect((await readCase()).laboratoryRequests?.requests[0]?.billing?.chargeItemId).toBeTruthy()
    await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
  } finally {
    await page.unrouteAll({ behavior: 'wait' })
  }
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
  const laboratory = page.getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)).json())
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('不兼容')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成不兼容检验 0101901A', exact: true }).click()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(laboratory.getByRole('region', { name: '待签批检验项目', exact: true }).locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
  const signResp = await signChangesetInWorkspace(page, { expectedGroups: 1 })
  const [issuedId] = await extractIssuedInvestigationRequestIds(signResp, 'laboratory')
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
  await list.getByRole('checkbox', { name: '选择取消：合成不兼容检验', exact: true }).check()
  await list.getByRole('button', { name: '集中取消申请', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '集中取消申请核对', exact: true })
  await expect(confirmation.getByRole('article')).toContainText('未取得结果 · 取消原因：不再需要')
  const failed = (await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)
  expect(failed?.status).toBe('generation-failed')
  expect(failed?.generationError?.code).toBe('INVESTIGATION_TRUTH_INCOMPATIBLE')
  expect(failed?.report).toBeUndefined()
  const cancelResponse = page.waitForResponse(response => response.url().endsWith(`/${issuedId}/actions/cancel`))
  await confirmation.getByRole('button', { name: '确认取消申请', exact: true }).click()
  expect((await cancelResponse).status()).toBe(200)
  await expect(confirmation).toHaveCount(0)
  await expect(list.getByRole('region', { name: '取消申请逐项结果', exact: true }).getByRole('status')).toHaveText('本次办理已结束 · 成功 1/1')
  await expect(list.getByRole('button', { name: '合成不兼容检验 已取消', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect((await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)?.status).toBe('cancelled')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByText('已取消', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: /取消检验申请|重试结果生成/ })).toHaveCount(0)
})

test('keeps the current category when another category finishes signing a changeset', async ({ page, browserApp, investigationCase }) => {
  let resumeSign: () => void = () => undefined
  let signStarted: () => void = () => undefined
  const waitingForSign = new Promise<void>(resolve => { signStarted = resolve })
  const signGate = new Promise<void>(resolve => { resumeSign = resolve })
  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    signStarted()
    await signGate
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
    const laboratory = page.getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
    await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
    const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
    await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
    await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
    await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
    await composer.getByRole('button', { name: '加入检验', exact: true }).click()
    await composer.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(laboratory.getByRole('region', { name: '待签批检验项目', exact: true }).locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)

    // 本例在原位确认后切换类别；80ms 熔断分支由服务端预演测试单独覆盖。
    let previewClockMs = 0
    browserApp.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).setTestHooks?.({
      nowMs: () => previewClockMs,
      onPreviewGroupStart: () => { previewClockMs += 10 },
    })
    const previewResponse = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/preview-sign')
    const signBar = page.locator('[data-changeset-sign-bar="true"]')
    await signBar.getByRole('button', { name: '签批 (1)', exact: true }).click()
    const previewResult = await previewResponse
    expect(previewResult.status()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResult.json())
    expect(preview).toMatchObject({ canSign: true, degraded: false, requiresSummaryConfirmation: false })
    expect(preview.groups).toEqual([expect.objectContaining({
      groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'ready', issues: [],
    })])
    await expect(page.getByRole('alertdialog', { name: /^签批确认（/ })).toHaveCount(0)
    const inlineConfirm = signBar.getByRole('button', { name: '确认签批', exact: true })
    await expect(inlineConfirm).toBeVisible()
    const signResponse = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign')
    await inlineConfirm.click()
    await waitingForSign

    const radiologyTab = page.getByRole('tab', { name: '放射检查', exact: true })
    await radiologyTab.click()
    await page.getByRole('button', { name: '添加放射检查', exact: true }).click()
    const imagingComposer = page.getByRole('dialog', { name: '选择放射检查', exact: true })
    await imagingComposer.getByLabel('搜索放射目录', { exact: true }).fill('保留当前放射检索')
    resumeSign()
    const signedResponse = await signResponse
    expect(signedResponse.status()).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signedResponse.json())
    expect(signed.data.outcome).toBe('committed')
    expect(signed.data.groups).toEqual([expect.objectContaining({
      groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'committed', error: null,
    })])
    // 他类签批完成只刷新病例：当前弹窗保持打开、未保存输入保留、页签不切换（弹窗打开时背景 aria-hidden）。
    await expect(imagingComposer).toBeVisible()
    await expect(page.getByRole('tab', { name: '放射检查', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await expect(imagingComposer.getByLabel('搜索放射目录', { exact: true })).toHaveValue('保留当前放射检索')
    await imagingComposer.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('tab', { name: '放射检查', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('region', { name: '待签批放射检查', exact: true })).toBeVisible()
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${investigationCase.outpatientCaseId}`)
    expect(doctorCaseDetailSchema.parse(await response.json()).laboratoryRequests?.requests).toHaveLength(1)
    await page.getByRole('tab', { name: '检验', exact: true }).click()
    await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: /^合成白细胞计数 / })).toHaveAttribute('aria-pressed', 'true')
  } finally {
    resumeSign()
    browserApp.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).setTestHooks?.(undefined)
    await page.unrouteAll({ behavior: 'wait' })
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
  const laboratory = page.getByRole('tabpanel', { name: /^检验(?:\s+\d+)?$/ })
  const pending = laboratory.getByRole('region', { name: '待签批检验项目', exact: true })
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
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('不存在项目')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await expect(composer.getByText('没有匹配记录', { exact: true })).toBeVisible()
  await composer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
  await expect(composer.getByRole('definition').filter({ hasText: /^全血$/ })).toBeVisible()
  await expect(composer.getByText('1 项指标', { exact: true })).toBeVisible()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
  await expect(page.getByRole('tab', { name: '检验 1', exact: true })).toBeVisible()

  await page.getByRole('tab', { name: '放射检查', exact: true }).click()
  await expect(page.getByRole('button', { name: '添加放射检查', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: '病理会诊', exact: true }).click()
  await page.getByRole('button', { name: '添加病理会诊', exact: true }).click()
  const pathologyComposer = page.getByRole('dialog', { name: '选择病理会诊', exact: true })
  await expect(pathologyComposer.getByLabel('搜索病理目录', { exact: true })).toBeVisible()
  await expect(pathologyComposer.getByText('无可送检的既往手术', { exact: true }).first()).toBeVisible()
  await pathologyComposer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('tab', { name: '检验 1', exact: true }).click()
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)

  const firstSignResp = await signChangesetInWorkspace(page, { expectedGroups: 1 })
  const [issuedId] = await extractIssuedInvestigationRequestIds(firstSignResp, 'laboratory')
  if (issuedId === undefined) throw new Error('Expected the issued laboratory request identity')
  await expect(page.getByRole('tab', { name: '检验', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true })).toBeVisible()
  const detail = laboratory.getByRole('region', { name: '申请详情', exact: true })
  await expect(detail.getByRole('heading', { name: '合成白细胞计数', exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: /检验报告/ })).toHaveCount(0)
  await expect(laboratory.getByRole('button', { name: '添加检验', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.requests[0]?.id).toBe(issuedId)

  const first = (await readCase()).laboratoryRequests?.requests.find(request => request.id === issuedId)
  expect(first?.billing).toBeDefined()
  await collectOutpatientInvestigation(browserApp, { caseId: investigationCase.outpatientCaseId,
    category: 'laboratory', chargeItemId: first!.billing!.chargeItemId })
  await browserApp.runtime.dispatchPending()
  await expect(detail.getByRole('heading', { name: '合成白细胞计数 · 检验报告', exact: true })).toBeVisible()
  await expect(detail.getByRole('table').getByText('11.2', { exact: true })).toBeVisible()
  await expect(detail.getByRole('table').getByText('×10^9/L', { exact: true })).toBeVisible()
  await expect(detail.getByRole('table').getByText('偏高', { exact: true })).toBeVisible()
  await expect(laboratory.getByText('共 1 份申请 · 1 份待阅', { exact: true })).toBeVisible()
  await laboratory.getByRole('button', { name: '待阅', exact: true }).click()
  await page.getByRole('button', { name: '连续阅读报告', exact: true }).click()
  const reader = page.getByRole('dialog', { name: '报告阅读与已阅确认', exact: true })
  await reader.getByRole('button', { name: '打开报告：合成白细胞计数', exact: true }).click()
  await expect(reader.getByRole('table').getByText('11.2', { exact: true })).toBeVisible()
  await reader.getByRole('checkbox', { name: '选择已阅：合成白细胞计数', exact: true }).check()
  await reader.getByRole('button', { name: '核对选中报告', exact: true }).click()
  const review = page.getByRole('dialog', { name: '报告已阅核对', exact: true })
  await review.getByRole('button', { name: '确认选中报告已阅', exact: true }).click()
  await expect(page.getByRole('region', { name: '报告已阅逐项结果', exact: true })).toContainText('成功 1/1')
  await page.getByRole('button', { name: '关闭阅读窗口', exact: true }).click()
  await expect(laboratory.getByText('共 1 份申请 · 0 份待阅', { exact: true })).toBeVisible()
  await expect(laboratory.getByText('没有匹配的申请', { exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: '合成白细胞计数 · 检验报告', exact: true })).toBeVisible()
  expect((await readCase()).laboratoryRequests?.requests[0]?.report?.acknowledgement).toBeDefined()
  await laboratory.getByRole('button', { name: '查看全部申请', exact: true }).click()

  const addition = laboratory.locator('[data-order-entry]')
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const additionComposer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await additionComposer.getByLabel('搜索检验目录', { exact: true }).fill('血红蛋白')
  await additionComposer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await additionComposer.getByRole('button', { name: '选择 合成血红蛋白 0100501A', exact: true }).click()
  await additionComposer.getByRole('button', { name: '加入检验', exact: true }).click()
  await additionComposer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
  await expect(addition.getByRole('button', { name: '开具检验申请', exact: true })).toHaveCount(0)
  await expect(addition).toBeVisible()

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('tab', { name: '检验', exact: true })).toBeVisible()
  await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(2)
  await laboratory.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: /^合成血红蛋白 / }).click()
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
  await expect(page.getByRole('tab', { name: '检验', exact: true })).toBeVisible()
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
    await expect(page.getByRole('tab', { name: 'Laboratory', exact: true })).toBeVisible()
    await page.getByRole('region', { name: 'Request list', exact: true }).getByRole('button', { name: /^合成血红蛋白 / }).click()
    const englishDetail = page.getByRole('region', { name: 'Request detail', exact: true })
    await expect(englishDetail.getByRole('table').getByText('135', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Read reports continuously', exact: true }).click()
    const englishReader = page.getByRole('dialog', { name: 'Read and acknowledge reports', exact: true })
    await englishReader.getByRole('button', { name: 'Open report: 合成血红蛋白', exact: true }).click()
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
