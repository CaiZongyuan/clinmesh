import { randomUUID } from 'node:crypto'
import { createPatientResponseSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema } from '@clinmesh/contracts/inpatient-clinical'
import { expect, test } from './fixtures.ts'
import { signInpatientChangeset, signInpatientFixtureDraft } from './inpatient-changeset.fixture.ts'
import { currentRoleHeader } from './request-role.ts'

test('W3-15 护士原位退回与医生新组修改重签保持原医嘱历史', async ({ page, browserApp: server }) => {
  const login = async (name: string, first = false) => {
    if (!first) {
      await page.getByRole('button', { name: '用户菜单' }).click()
      await page.getByRole('menuitem', { name: '退出登录' }).click()
    }
    await page.getByLabel('账户邮箱').fill(`${name}@demo.clinmesh.local`)
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
  }
  await page.goto(`${server.origin}/registration`)
  await login('registrar', true)
  const api = {
    get: (path: string) => page.request.get(`${server.origin}${path}`),
    post: async (path: string, input: unknown) => page.request.post(`${server.origin}${path}`, {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) }, data: { input },
    }),
  }
  const patientResponse = await page.request.post(`${server.origin}/api/his/v1/patients`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) },
    data: { expectedVersions: {}, input: { name: '合成退回住院患者', gender: 'male', birthDate: '1988-01-01', identifier: `W315-${randomUUID()}` } },
  })
  expect(patientResponse.status()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const session = sessionContextSchema.parse(await (await api.get('/api/auth/context')).json())
  const admittedResponse = await api.post('/api/his/v1/inpatient/admissions', { expectedEpoch: session.actor.epoch, patientId: patient.id, patientVersion: patient.versionId,
    admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000 })
  expect(admittedResponse.status()).toBe(200)
  const admission = inpatientCommandResponseSchema.parse(await admittedResponse.json()).data.admission
  await login('ward-nurse')
  const received = await api.post(`/api/his/v1/inpatient/admissions/${admission.id}/receive`, { encounterVersion: admission.versionId, bedId: 'bed-general-1' })
  expect(received.status()).toBe(200)
  await login('inpatient-doctor')
  const catalog = inpatientFullCatalogSchema.parse(await (await api.get('/api/his/v1/inpatient/clinical-catalog')).json()), service = catalog.services[0]!
  await signInpatientFixtureDraft(api, admission.id, { groupKind: 'inpatient-order', orderAction: 'issue', action: 'patch', operations: Object.entries({ kind: 'service', duration: 'temporary', catalogItemId: service.id, catalogVersion: service.version, doseQuantity: 1 })
    .map(([key, value]) => ({ kind: 'set', fieldPath: `inpatientOrder.${key}`, value })) })
  await login('ward-nurse')
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await page.getByRole('button', { name: '退回医生', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '退回医生', exact: true })
  await expect(dialog.getByRole('button', { name: '确认退回', exact: true })).toBeDisabled()
  await dialog.getByLabel('退回理由').fill('请核对护理数量')
  await dialog.getByRole('button', { name: '确认退回', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await login('inpatient-doctor')
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await expect(page.locator('[data-downstream-returns]')).toContainText('病区护士校对')
  await expect(page.locator('[data-downstream-returns]')).toContainText('请核对护理数量')
  await page.getByRole('button', { name: '修改后重签', exact: true }).click()
  await page.getByRole('spinbutton', { name: '每次数量', exact: true }).fill('2')
  await page.getByRole('spinbutton', { name: '每次数量', exact: true }).blur()
  await signInpatientChangeset(page, 1)
  await expect(page.locator('[data-downstream-returns]')).toContainText('已重新签批')
  await page.reload()
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await expect(page.locator('[data-downstream-returns]')).toContainText('已重新签批')
  await expect(page.getByText('已退回', { exact: true }).first()).toBeVisible()
})
