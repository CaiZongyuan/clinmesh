import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReferenceConcept } from '@clinmesh/contracts/reference-data'
import { confirmDiagnosisResponseSchema, diagnosisDraftResponseSchema, doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import { test as base, expect } from './outpatient-diagnosis-batch.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

const diagnoses: ReferenceConcept[] = [
  { id: 'synthetic:diagnosis:fever', code: 'R50.9', display: '合成参考发热' },
  { id: 'synthetic:diagnosis:influenza', code: 'J11.1', display: '合成参考流感' },
  { id: 'synthetic:diagnosis:headache', code: 'R51.9', display: '合成参考头痛' },
].map(item => ({ ...item, domain: 'diagnosis', status: 'active', version: 'synthetic-v1',
  system: 'https://example.test/synthetic-diagnosis', sourceLocator: `synthetic:e2e:${item.id}` }))

const test = base.extend({
  browserApp: async ({ webRoot }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reference-diagnosis-e2e-'))
    try {
      const referenceDatabasePath = await createInvestigationReferenceDatabase(directory, [], { diagnoses })
      const app = await startBrowserServer(webRoot, {
        activeReferenceReleaseId: 'investigation-e2e-v1', referenceDatabasePath,
        syntheaProvider: new StubSyntheaProvider(), patientPersonaModel: 'synthetic-persona',
        chatCompletionsProvider: { completeJson: async input => {
          if (input.schemaName !== 'patient_persona') throw new Error(`Unexpected synthetic schema: ${input.schemaName}`)
          return { model: input.model, content: JSON.stringify(persona) }
        } },
      })
      try { await use(app) } finally { await app.close() }
    } finally { await rm(directory, { recursive: true, force: true }) }
  },
})

for (const width of [1600, 390]) test(`参考目录诊断刷新后可直接追加，并保留缺少目录元数据的私稿 ${width}px`, async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width, height: 1000 })
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  const reopen = async () => {
    await page.reload()
    await openQueue(page)
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await closeQueue(page)
    await openWorkspaceTab(page, '诊断')
  }
  const before = await readCase(), encounter = `Encounter/${before.encounter.id}`
  const expected = [
    { catalogItemId: diagnoses[0]!.id, role: 'primary', verificationStatus: 'confirmed', note: '合成参考主诊断备注' },
    { catalogItemId: diagnoses[1]!.id, role: 'secondary', verificationStatus: 'refuted', note: '合成参考排除诊断备注' },
  ]
  const path = `${browserApp.origin}/api/his/v1/encounters/${before.encounter.id}/diagnosis`
  const saved = await page.request.put(`${path}/draft`, {
    headers: { origin: browserApp.origin, 'idempotency-key': randomUUID() },
    data: { expectedVersions: { [encounter]: before.encounter.versionId }, input: { expectedDraftVersion: 0, entries: expected } },
  })
  expect(saved.status()).toBe(200)
  const draft = diagnosisDraftResponseSchema.parse(await saved.json()).data
  const recorded = await page.request.post(`${path}/actions/confirm`, {
    headers: { origin: browserApp.origin, 'idempotency-key': randomUUID() },
    data: { expectedVersions: { [encounter]: before.encounter.versionId }, input: { expectedDraftVersion: draft.draftVersion } },
  })
  expect(recorded.status()).toBe(200)
  const original = confirmDiagnosisResponseSchema.parse(await recorded.json()).data.confirmation
  for (const [index, entry] of original.entries.entries()) expect(entry.referenceConcept?.id).toBe(diagnoses[index]!.id)
  await reopen()
  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择诊断', exact: true }), added = diagnoses[2]!
  await composer.getByRole('button', { name: `选择 ${added.display} ${added.code}`, exact: true }).click()
  await composer.getByLabel('诊断备注', { exact: true }).fill('合成参考新增诊断备注')
  await composer.getByRole('button', { name: '加入诊断', exact: true }).click()
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  expected.push({ catalogItemId: added.id, role: 'secondary', verificationStatus: 'provisional', note: '合成参考新增诊断备注' })
  await expect.poll(async () => (await readCase()).diagnosis?.draft?.entries).toMatchObject(expected)
  // 模拟修复前已恢复到浏览器的私稿：只移除目录元数据，临床输入保持原样。
  expect(await page.evaluate(() => {
    const keys = Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.outpatient-investigation.diagnosis:v1:'))
    for (const key of keys) {
      const value = JSON.parse(sessionStorage.getItem(key)!)
      for (const entry of value.entries) delete entry.referenceConcept
      sessionStorage.setItem(key, JSON.stringify(value))
    }
    return keys.length
  })).toBe(1)
  await reopen()
  const pending = page.getByRole('region', { name: '待确认诊断', exact: true })
  await expect(pending.getByText('该诊断目录条目已不可用，请刷新建议。', { exact: true })).toHaveCount(0)
  await pending.getByRole('button', { name: `编辑诊断 ${diagnoses[0]!.display}`, exact: true }).click()
  const editor = page.getByRole('dialog', { name: '编辑诊断', exact: true })
  await editor.getByLabel('诊断备注', { exact: true }).fill('合成参考主诊断保留的新备注')
  await editor.getByRole('button', { name: '保存修改', exact: true }).click()
  expected[0]!.note = '合成参考主诊断保留的新备注'
  await expect.poll(async () => (await readCase()).diagnosis?.draft?.entries).toMatchObject(expected)
  await pending.getByRole('button', { name: /^确认修订诊断/ }).click()
  await expect.poll(async () => (await readCase()).diagnosis?.confirmation?.revisionNumber).toBe(2)
  await reopen()
  const final = await readCase()
  expect(final.diagnosis?.confirmation?.entries).toHaveLength(3)
  expect(final.diagnosis?.confirmation?.entries).toEqual(expect.arrayContaining(expected.map(entry => expect.objectContaining(entry))))
  for (const entry of final.diagnosis!.confirmation!.entries) expect(entry.referenceConcept?.id).toBe(entry.catalogItemId)
  expect(final.diagnosis?.history?.find(revision => revision.id === original.id)?.entries).toEqual(original.entries)
})
