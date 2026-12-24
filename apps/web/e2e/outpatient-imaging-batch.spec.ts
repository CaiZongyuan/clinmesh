import { randomUUID } from 'node:crypto'
import { test as base, expect } from './fixtures.ts'
import { openDoctorFirstVisit, readDoctorBillingCase, startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { investigationCategoryTab, openWorkspaceTab } from './workspace-tabs.fixture.ts'

const test = base.extend<{ imagingServer: Awaited<ReturnType<typeof startInvestigationBillingServer>> }>({
  imagingServer: async ({ webRoot }, use) => {
    const server = await startInvestigationBillingServer(webRoot, true)
    try { await use(server) } finally { await server.close() }
  },
})

for (const outcome of ['success', 'failure'] as const) {
  test(`handles single-track imaging discard on ${outcome} while keeping pending rows safe on server failure`, async ({ page, imagingServer: server }) => {
    await openDoctorFirstVisit(page, server)
    const initial = await readDoctorBillingCase(page, server)
    const roleHeader = await currentRoleHeader(page, server.origin)
    const staged = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/edit`, {
      headers: { 'idempotency-key': `synthetic-discard-${outcome}-${randomUUID()}`, origin: server.origin, ...roleHeader },
      data: {
        input: {
          subjectKind: 'outpatient',
          subjectId: initial.caseId,
          expectedRev: 0,
          edits: [
            {
              groupKind: 'investigation-batch',
              investigationKind: 'imaging',
              action: 'patch',
              operations: [
                {
                  kind: 'upsert-row',
                  fieldPath: 'investigation.items',
                  rowId: 'img-ct-discard-test',
                  value: {
                    rowId: 'img-ct-discard-test',
                    serviceId: 'imaging-chest-ct-plain',
                    indication: '合成检查指征',
                  },
                },
              ],
            },
          ],
        },
      },
    })
    expect(staged.status(), await staged.text()).toBe(200)
    await page.reload()
    await openWorkspaceTab(page, '检验')
    await page.getByRole('tab', { name: /^放射检查 1$/ }).click()
    const pending = page.getByRole('region', { name: '待签批放射检查', exact: true })
    await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
    await expect(pending.getByText('胸部 CT 平扫', { exact: true })).toBeVisible()
    let releaseDiscard: () => void = () => { throw new Error('Discard is not pending') }
    const discarding = new Promise<void>(resolve => { releaseDiscard = resolve })
    let discards = 0
    await page.route('**/api/his/v1/clinical-changesets/actions/edit', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      discards += 1
      await discarding
      if (outcome === 'failure') {
        return route.fulfill({
          status: 409,
          json: {
            error: { code: 'WORKFLOW_CONFLICT', message: '合成待签批清空失败' },
          },
        })
      }
      return route.continue()
    })
    try {
      const trigger = pending.getByRole('button', { name: '清空待签批', exact: true })
      await trigger.click()
      await expect.poll(() => discards).toBe(1)
      await expect(trigger).toBeDisabled()
      releaseDiscard()
      if (outcome === 'failure') {
        await expect(pending.getByRole('alert')).toBeVisible()
        await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
        await expect(page.getByRole('tab', { name: '放射检查 1', exact: true })).toBeVisible()
      } else {
        await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
        await expect(pending.getByText('暂无待签批放射检查', { exact: true })).toBeVisible()
        await expect(page.getByRole('tab', { name: '放射检查', exact: true })).toBeVisible()
      }
      const current = await readDoctorBillingCase(page, server)
      expect(current.imagingRequests?.requests).toHaveLength(0)
      expect(discards).toBe(1)
    } finally {
      releaseDiscard()
    }
  })
}

test('restores two single-track imaging drafts across reload and signs both with updated pricing without loading pixel routes', async ({ page, imagingServer: server }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const pixels: string[] = []
  await page.route('**/api/his/v1/imaging-studies/**', async route => { pixels.push(route.request().url()); await route.abort() })
  await openDoctorFirstVisit(page, server)
  const enter = async () => {
    await openWorkspaceTab(page, '检验')
    await page.getByRole('tab', { name: /^放射检查(?:\s+\d+)?$/ }).click()
  }
  await enter()
  const pending = page.getByRole('region', { name: '待签批放射检查', exact: true })
  await pending.getByRole('button', { name: '添加放射检查', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择放射检查', exact: true })
  for (const [name, indication] of [['胸部 CT 平扫', '持续咳嗽，合成 CT 指征。'], ['胸片', '胸痛，合成胸片独立指征。']]) {
    await composer.getByRole('button', { name: new RegExp(`^${name}`) }).click()
    await composer.getByLabel('检查指征', { exact: true }).fill(indication!)
    await composer.getByRole('button', { name: '加入放射检查', exact: true }).click()
    await expect(composer).toBeVisible()
  }
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
  await investigationCategoryTab(page).click()
  await expect(page.getByRole('tab', { name: '放射检查 2', exact: true })).toBeVisible()
  await page.reload()
  await enter()
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '放射检查 2', exact: true })).toBeVisible()
  await expect(pending.getByText('持续咳嗽，合成 CT 指征。', { exact: true })).toBeVisible()
  await expect(pending.getByText('胸痛，合成胸片独立指征。', { exact: true })).toBeVisible()
  expect((await readDoctorBillingCase(page, server)).imagingRequests?.requests).toHaveLength(0)

  const changed = server.runtime.database.driver.prepare(`UPDATE hospital_service_catalog SET version=version+1,
    config_json=json_set(config_json, '$.imagingService.version', version+1,
      '$.imagingService.outpatientBilling.version', 2, '$.imagingService.outpatientBilling.priceFen', 9000)
    WHERE service_id='imaging-chest-radiograph'`).run()
  expect(changed.changes).toBe(1)

  const signPosts: Array<{ key: string | undefined; body: unknown }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect.poll(async () => (await readDoctorBillingCase(page, server)).imagingRequests?.requests.length).toBe(2)
  expect(signPosts).toHaveLength(1)

  const records = (await readDoctorBillingCase(page, server)).imagingRequests!.requests
  expect(new Set(records.map(item => item.service.id)).size).toBe(2)
  expect(new Set(records.map(item => item.billing?.chargeItemId)).size).toBe(2)
  expect(records.map(item => item.billing?.remainingFen).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([9000, 30000])

  await page.reload()
  await enter()
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '放射检查', exact: true })).toBeVisible()
  expect((await readDoctorBillingCase(page, server)).imagingRequests?.requests).toHaveLength(2)
  expect(pixels).toEqual([])
})
