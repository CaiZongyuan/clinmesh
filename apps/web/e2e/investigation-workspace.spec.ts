import { randomUUID } from 'node:crypto'
import { currentRoleHeader } from './request-role.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, doctorCaseDetailSchema } from '@clinmesh/contracts/his'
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
  await signBar.getByRole('button', { name: /^核对\d+ 项检验检查$/ }).click()
  const summaryDialog = page.getByRole('alertdialog', { name: '签署前核对' })
  await summaryDialog.getByRole('button', { name: /^签发/ }).click()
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

test('门诊刷新恢复处方过敏问题到对应行，另一窗口更新版本后重取新预演', async ({ page, browserApp, investigationCase }) => {
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  const { origin, runtime } = browserApp
  const subjectId = investigationCase.outpatientCaseId
  const detail = await satisfyOutpatientOrderPrerequisitesAndRefresh(page, origin, subjectId)
  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  runtime.fhir.create(scope, {
    resourceType: 'AllergyIntolerance', id: randomUUID(),
    clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
    verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }] },
    category: ['medication'], code: { coding: [{ code: 'OSELTAMIVIR', display: '磷酸奥司他韦胶囊过敏' }], text: '磷酸奥司他韦胶囊过敏' },
    patient: { reference: `Patient/${investigationCase.patientId}` },
  })
  const endpoint = `${origin}/api/his/v1/clinical-changesets`
  const read = async () => readClinicalChangesetResponseSchema.parse(await (await page.request.get(
    `${endpoint}?subjectKind=outpatient&subjectId=${subjectId}`,
  )).json()).changeset
  const edited = await page.request.post(`${endpoint}/actions/edit`, {
    headers: { origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(page, origin) },
    data: { input: { subjectKind: 'outpatient', subjectId, expectedRev: (await read())?.rev ?? 0,
      edits: [{ groupKind: 'prescription-sheet', action: 'patch', operations: [
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'safe',
          value: { catalogItemId: 'medication-acetaminophen', doseText: '0.5 g', frequencyCode: 'PRN', routeCode: 'PO', quantity: 3 } },
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'blocked',
          value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } },
      ] }] } },
  })
  const draft = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const group = draft.groups.find(item => item.groupKind === 'prescription-sheet')!
  const review = async (tab: typeof page) => {
    await tab.getByRole('button', { name: '核对处方（2 种药）', exact: true }).click()
    await expect(tab.getByRole('alertdialog', { name: '签署前核对' }).getByRole('button', { name: '签发处方（2 种药）', exact: true })).toBeDisabled()
    const preview = (await read())!.lastPreview!
    expect(preview.rev).toBe(draft.rev)
    expect(preview.groups[0]?.issues).toContainEqual(expect.objectContaining({ fieldPath: 'prescription.items[blocked]', severity: 'hard-block' }))
    return preview
  }
  await page.reload()
  const first = await review(page)
  await page.reload()
  const restored = page.getByRole('list', { name: '最近预演问题' }).locator(`[data-preview-group-id="${group.groupId}"]`)
  await expect(restored.locator(':scope > ul > li').filter({ hasText: '75 mg' })).toContainText('过敏')
  await expect(restored).not.toContainText('0.5 g')
  await expect(page.getByRole('button', { name: /^签(?:发|署)/ })).toHaveCount(0)
  const other = await page.context().newPage()
  try {
    const encounter = runtime.fhir.read(scope, 'Encounter', detail.encounter.id)
    runtime.fhir.update(scope, encounter, encounter.meta!.versionId!)
    await other.goto(page.url())
    await expect(other.getByRole('button', { name: '核对处方（2 种药）', exact: true })).toBeEnabled()
    await expect(other.getByRole('list', { name: '最近预演问题' })).toHaveCount(0)
    await page.bringToFront()
    await expect(restored).toHaveCount(0)
    const next = await review(other)
    expect(next.payloadDigest).not.toBe(first.payloadDigest)
    await page.bringToFront()
    await expect(restored).toContainText('过敏')
    await expect(page.getByRole('button', { name: /^签(?:发|署)/ })).toHaveCount(0)
  } finally {
    await other.close()
  }
})

test('keeps the laboratory group in draft after a stale version echo (409) and signs cleanly after a fresh preview', async ({ page, browserApp, investigationCase }) => {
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
  const previews: Array<z.infer<typeof previewClinicalChangesetSignResponseSchema>> = []
  let recoverPosts = 0

  await page.route('**/api/his/v1/clinical-changesets/actions/preview-sign', async route => {
    const response = await route.fetch()
    const body = previewClinicalChangesetSignResponseSchema.parse(await response.json())
    previews.push(body)
    if (previews.length > 1) return route.fulfill({ response })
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
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/recover') recoverPosts++
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })

  try {
    const firstSign = await signChangesetInWorkspace(page, { expectedGroups: 1, expectSuccess: false })
    expect(firstSign.status()).toBe(409)
    expect(apiErrorSchema.parse(await firstSign.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
    expect((await readCase()).laboratoryRequests?.requests ?? []).toHaveLength(0)

    const recoveryPanel = page.locator('[data-changeset-recovery-panel]')
    await expect(recoveryPanel).toHaveCount(0)
    const summary = page.getByRole('alertdialog', { name: '签署前核对' })
    const bar = page.locator('[data-changeset-sign-bar="true"]')
    await expect(bar.getByText(/请重新预演后再签批/)).toBeVisible()
    await expect(summary).toHaveCount(0)
    await expect(bar.getByRole('button', { name: /^签(?:发|署)/ })).toHaveCount(0)
    await expect(bar.getByRole('button', { name: /^核对\d+ 项检验检查$/ })).toBeEnabled()
    expect(previews).toHaveLength(1)
    const query = new URLSearchParams({ subjectKind: 'outpatient', subjectId: investigationCase.outpatientCaseId })
    const read = await page.request.get(`${browserApp.origin}/api/his/v1/clinical-changesets?${query}`)
    expect(read.status()).toBe(200)
    const draft = readClinicalChangesetResponseSchema.parse(await read.json()).changeset!
    expect(draft).toMatchObject({ status: 'open', rev: previews[0]!.rev, attentionReason: null })
    expect(draft.groups.filter(group => previews[0]!.selectedGroupIds.includes(group.groupId))).toMatchObject([
      { status: 'draft', investigationKind: 'laboratory', executionBinding: null, executionIdempotencyKey: null, error: null },
    ])

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const encounter = browserApp.runtime.fhir.read(scope, 'Encounter', current.encounter.id)
    const updated = browserApp.runtime.fhir.update(scope, encounter, current.encounter.versionId)
    await page.reload()
    await openWorkspaceTab(page, '检验检查')
    await expect(recoveryPanel).toHaveCount(0)
    await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
    await expect(pending.getByText('合成白细胞计数', { exact: true })).toBeVisible()

    const secondSign = await signChangesetInWorkspace(page, { expectedGroups: 1 })
    const issuedIds = await extractIssuedInvestigationRequestIds(secondSign, 'laboratory')
    expect(issuedIds).toHaveLength(1)
    await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.length).toBe(1)
    expect(signPosts).toHaveLength(2)
    expect(recoverPosts).toBe(0)
    expect(previews).toHaveLength(2)
    expect(previews[1]!.selectedGroupIds).toEqual(previews[0]!.selectedGroupIds)
    expect(previews[1]!.payloadDigest).not.toBe(previews[0]!.payloadDigest)
    expect(previews[1]!.expectedVersions[`Encounter/${current.encounter.id}`]).toBe(updated.meta!.versionId)
    expect(signPosts[0]?.body).toMatchObject({ input: { previewDigest: previews[0]!.payloadDigest, expectedVersions: { [`Encounter/${current.encounter.id}`]: staleVersion } } })
    expect(signPosts[1]?.body).toEqual({ input: {
      subjectKind: 'outpatient', subjectId: investigationCase.outpatientCaseId, expectedRev: draft.rev,
      selectedGroupIds: previews[1]!.selectedGroupIds, previewDigest: previews[1]!.payloadDigest, expectedVersions: previews[1]!.expectedVersions,
    } })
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
  await expect(detail.getByText('未出结果，请取消或调整申请。', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: /重试结果生成/ })).toHaveCount(0)
  const list = laboratory.getByRole('region', { name: '申请列表', exact: true })
  // 未出结果的申请在首屏未完成清单中，行内只给当前允许的取消。
  const pending = page.getByRole('region', { name: '未完成 1 项', exact: true })
  await expect(pending).toContainText('未出结果')
  await expect(pending.getByRole('button', { name: '重试：合成不兼容检验', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^集中(取消|重试)申请$/ })).toHaveCount(0)
  await pending.getByRole('button', { name: '取消申请：合成不兼容检验', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '取消申请核对', exact: true })
  await expect(confirmation.getByRole('article')).toContainText('未出结果 · 取消原因：不再需要')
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

    // 本例在签发后切换类别；80ms 熔断分支由服务端预演测试单独覆盖。
    let previewClockMs = 0
    browserApp.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).setTestHooks?.({
      nowMs: () => previewClockMs,
      onPreviewGroupStart: () => { previewClockMs += 10 },
    })
    const previewResponse = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/preview-sign')
    const signBar = page.locator('[data-changeset-sign-bar="true"]')
    await signBar.getByRole('button', { name: /^核对\d+ 项检验检查$/ }).click()
    const previewResult = await previewResponse
    expect(previewResult.status()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResult.json())
    expect(preview).toMatchObject({ canSign: true, degraded: false, requiresSummaryConfirmation: false })
    expect(preview.groups).toEqual([expect.objectContaining({
      groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'ready', issues: [],
    })])
    const issue = page.getByRole('alertdialog', { name: '签署前核对' }).getByRole('button', { name: '签发1 项检验检查' })
    await expect(issue).toBeVisible()
    const signResponse = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign')
    await issue.click()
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
  // 报告回来后首屏为待阅清单，开单区收为一行；页面行只标轻重，不显示指标数值。
  const reports = page.getByRole('region', { name: '报告 1 份 · 待查看 1', exact: true })
  await expect(reports).toBeVisible()
  const reportRow = reports.getByRole('listitem').filter({ hasText: '合成白细胞计数' })
  await expect(reportRow).toContainText('异常 1 项')
  await expect(reportRow).not.toContainText('11.2')
  const ordering = page.getByRole('button', { name: /^(继续开单|收起开单区)/ })
  await expect(ordering).toHaveAttribute('aria-expanded', 'false')
  await expect(detail).toBeHidden()
  await reportRow.getByRole('button', { name: '阅读：合成白细胞计数', exact: true }).click()
  // 门诊使用统一阅读器：打开全文即记录同次查看，正式复核并入临床签署。
  const reader = page.getByRole('dialog', { name: '本次报告', exact: true })
  await expect(reader.getByRole('article', { name: '当前报告全文', exact: true }).getByRole('heading', { name: '合成白细胞计数', exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('11.2', { exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('×10^9/L', { exact: true })).toBeVisible()
  await expect(reader.getByRole('table').getByText('偏高', { exact: true })).toBeVisible()
  await expect(reader.getByRole('button', { name: '打开报告：合成白细胞计数', exact: true })).toContainText('已查看待复核')
  await reader.getByRole('button', { name: '关闭阅读窗口', exact: true }).click()
  await expect(reader).toBeHidden()
  await ordering.click()
  await expect(ordering).toHaveAttribute('aria-expanded', 'true')
  await expect(detail.getByRole('heading', { name: '合成白细胞计数 · 检验报告', exact: true })).toBeVisible()
  const viewedDetail = await readCase()
  const firstReportId = viewedDetail.laboratoryRequests?.requests[0]?.report?.diagnosticReportId
  expect(viewedDetail.sameVisitReportViews?.some(view => view.reportId === firstReportId)).toBe(true)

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

  await openWorkspaceTab(page, '病历记录')
  await expect(page.getByLabel('辅助检查', { exact: true })).toHaveValue('暂无本院辅助检查结果。')
  await page.getByRole('button', { name: /^全部采纳/ }).click()
  await expect(page.getByLabel('辅助检查', { exact: true })).toHaveValue(/合成白细胞计数.*11\.2/)
  await page.getByLabel('评估', { exact: true }).fill('白细胞计数升高，需结合症状进一步评估。')
  await page.getByLabel('处置', { exact: true }).fill('加查血红蛋白，结合血常规结果复评。')
  await page.getByLabel('随访', { exact: true }).fill('检验结果回报后复诊，症状加重及时就诊。')
  await page.getByLabel('随访', { exact: true }).blur()
  await openWorkspaceTab(page, '检验检查')
  await signChangesetInWorkspace(page, { expectedGroups: 2, expectedReviewCount: 1 })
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
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: '合成白细胞计数 已复核', exact: true })).toBeVisible()

  await page.reload()
  await openWorkspaceTab(page, '检验检查')
  await expect(page.getByRole('region', { name: '报告 2 份 · 待查看 1', exact: true })).toBeVisible()
  await expect(laboratory.getByRole('region', { name: '申请列表', exact: true })).toBeHidden()
  await page.getByRole('button', { name: /^继续开单/ }).click()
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
    const englishReports = page.getByRole('region', { name: fontSize === 'Standard' ? 'Reports 2 · Unread 1' : 'Reports 2 · Unread 0', exact: true })
    await expect(englishReports).toBeVisible()
    await englishReports.getByRole('button', { name: 'Read: 合成血红蛋白', exact: true }).click()
    const englishReader = page.getByRole('dialog', { name: 'Current visit reports', exact: true })
    await expect(englishReader.getByRole('table').getByText('135', { exact: true })).toBeVisible()
    const reportEntry = englishReader.getByRole('button', { name: 'Open report: 合成血红蛋白', exact: true })
    await expect(reportEntry).toContainText('Viewed · pending review')
    await reportEntry.scrollIntoViewIfNeeded()
    await expect(reportEntry).toBeInViewport()
    const closeReader = englishReader.getByRole('button', { name: 'Close reading window', exact: true })
    await expect(closeReader).toBeEnabled()
    expect((await readCase()).laboratoryRequests?.requests.find(request => request.id !== issuedId)?.status).toBe('reported')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.goto(`${browserApp.origin}/settings`)
  }
  expect(pageErrors).toEqual([])
})
