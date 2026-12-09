import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { clinicalChangesetSignPreviewResultSchema } from '@clinmesh/contracts/clinical-proposal'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { expect, openDsapScenario, selectDsapPatient, test } from './dsap.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

/*
 * 无指征临床警示与“缺项待补”的单轨待签批界面验证：
 * 首个用例走“功能检查待签批→签批预演警示→填理由放行签批”路径，验证缺项待补提示、
 * 底部签批汇总弹层的警示文案（不泄露内部编码）、Override 必填表单和带放行理由的真实签批提交；
 * 第二用例验证放射检查待签批行下的“缺项待补”行内提示。
 */
const shotDir = process.env.DSAP_SHOT_DIR
const pendingMessage = '缺项待补：先做心电图和肌钙蛋白，再判断该项目的适应证；资料不全不拦截，可以直接开具。'
const warningMessage = '低危非心源性胸壁痛，缺少冠心病 / ACS 或心肌缺血的客观依据，如需继续开立请登记临床放行理由。'

async function shoot(page: Page, name: string, target: Locator) {
  if (shotDir === undefined) return
  mkdirSync(shotDir, { recursive: true })
  const original = page.viewportSize()!
  for (const width of [1600, 1280]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.locator('.clinmesh-web-root').evaluate(element => element.classList.contains('dark'))).toBe(colorScheme === 'dark')
      await target.scrollIntoViewIfNeeded()
      await page.screenshot({ animations: 'disabled', path: `${shotDir}/${name}-${width}-${colorScheme}.png` })
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize(original)
}

test('检查页缺项待补、签批预演警示与填放行理由签批', async ({ page, dsapApp }) => {
  test.setTimeout(180_000)
  const { chestWallPainLowRisk } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  const previews: string[] = []
  await page.route('**/clinical-prompts?*timing=order-sign*', async route => {
    previews.push(route.request().url())
    const bundle = clinicalPromptBundleSchema.parse(await (await route.fetch()).json())
    await route.fulfill({ json: { ...bundle, pendingIndications: [{ catalogItemId: 'examination-ecg-12-lead', messageZh: pendingMessage, missingInputs: ['心电图', '肌钙蛋白'], orderDisplay: '常规十二导联心电图' }] } })
  })
  await page.route('**/api/his/v1/clinical-changesets/actions/preview-sign', async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    const parsed = clinicalChangesetSignPreviewResultSchema.parse(await response.json())
    const injected = {
      ...parsed,
      requiresSummaryConfirmation: true,
      groups: parsed.groups.map(group => (
        group.groupKind === 'investigation-batch' && group.investigationKind === 'examination'
          ? {
              ...group,
              status: 'warning' as const,
              issues: [
                ...group.issues,
                {
                  severity: 'warning' as const,
                  code: 'INVESTIGATION_WITHOUT_INDICATION',
                  message: warningMessage,
                  overridable: true,
                  source: 'cds' as const,
                },
              ],
            }
          : group
      )),
    }
    await route.fulfill({ response, json: injected })
  }, { times: 1 })

  const signBodies: unknown[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signBodies.push(request.postDataJSON())
    }
  })

  await openDsapScenario(page, dsapApp, chestWallPainLowRisk)
  await selectDsapPatient(page, chestWallPainLowRisk)
  await openWorkspaceTab(page, '检验检查')
  await page.getByRole('tab', { name: /^功能检查(?:\s+\d+)?$/ }).click()
  await page.getByLabel('检查指征', { exact: true }).fill('左侧胸壁压痛，排除心源性胸痛')
  await page.getByRole('button', { name: '添加功能检查', exact: true }).click()

  const line = page.locator('[data-pending-indication]')
  await expect(line).toContainText(pendingMessage)
  expect(previews.at(-1)).toContain('catalogItemId=examination-ecg-12-lead')
  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(signBar.getByRole('button', { name: '签批 (1)', exact: true })).toBeEnabled()
  await shoot(page, 'pending-line', line)

  await signBar.getByRole('button', { name: '签批 (1)', exact: true }).click()
  const dialog = page.getByRole('alertdialog', { name: '签批确认（1 项）', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('需确认提示', { exact: true })).toBeVisible()
  await expect(dialog).toContainText(warningMessage)
  await expect(dialog).not.toContainText('INVESTIGATION_WITHOUT_INDICATION')
  await expect(dialog).not.toContainText('DiagnosticReport/')
  await expect(dialog.getByRole('button', { name: '确认签批', exact: true })).toBeDisabled()
  await shoot(page, 'banner-after', dialog)

  await dialog.getByRole('combobox', { name: '临床放行原因', exact: true }).click()
  await page.getByRole('option', { name: '患者知情选择', exact: true }).click()
  await dialog.getByLabel('临床放行说明', { exact: true }).fill('患者焦虑并强烈要求排外')
  const confirmButton = dialog.getByRole('button', { name: '确认签批', exact: true })
  await expect(confirmButton).toBeEnabled()
  const signResponse = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign')
  await confirmButton.click()
  expect((await signResponse).status()).toBe(200)

  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('暂无待签批功能检查', { exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '功能检查', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '申请列表', exact: true })).toBeVisible()
  expect(signBodies).toHaveLength(1)
  expect(signBodies[0]).toMatchObject({
    input: {
      groupOverrides: [
        {
          override: {
            acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'],
            note: '患者焦虑并强烈要求排外',
            reasonCode: 'patient-informed-refusal',
          },
        },
      ],
    },
  })
})

test('放射检查待签批行：行下显示缺项待补', async ({ page, dsapApp }) => {
  test.setTimeout(180_000)
  const { chestWallPainLowRisk } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  const serviceId = 'imaging-chest-ct-plain'
  await page.route('**/clinical-prompts?*timing=order-sign*', async route => {
    const url = new URL(route.request().url())
    const bundle = clinicalPromptBundleSchema.parse(await (await route.fetch()).json())
    const catalogItemId = url.searchParams.get('catalogItemId')
    await route.fulfill({ json: { ...bundle, pendingIndications: catalogItemId === serviceId ? [{ catalogItemId, messageZh: pendingMessage, missingInputs: ['心电图'], orderDisplay: '胸部 CT 平扫' }] : [] } })
  })
  await openDsapScenario(page, dsapApp, chestWallPainLowRisk)
  const staged = await page.request.post(`${dsapApp.origin}/api/his/v1/clinical-changesets/actions/edit`, {
    data: {
      input: {
        subjectKind: 'outpatient',
        subjectId: chestWallPainLowRisk.caseId,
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
                rowId: 'img-ct-pending-indication',
                value: {
                  rowId: 'img-ct-pending-indication',
                  serviceId,
                  indication: '胸壁疼痛，评估',
                },
              },
            ],
          },
        ],
      },
    },
    headers: { 'idempotency-key': `dsap-indication-alert-imaging-${randomUUID()}`, origin: dsapApp.origin, ...(await currentRoleHeader(page, dsapApp.origin)) },
  })
  expect(staged.status(), await staged.text()).toBe(200)
  await selectDsapPatient(page, chestWallPainLowRisk)
  await openWorkspaceTab(page, '检验检查')
  await page.getByRole('tab', { name: '放射检查 1', exact: true }).click()
  const row = page.getByRole('region', { name: '待签批放射检查', exact: true }).locator('[data-changeset-row-mode="adopted"]').filter({ hasText: '胸部 CT 平扫' })
  await expect(row).toHaveCount(1)
  await expect(row.locator('[data-pending-indication]')).toContainText(pendingMessage)
  await shoot(page, 'imaging-row', row)
})
