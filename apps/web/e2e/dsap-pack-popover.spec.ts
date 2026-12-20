import { randomUUID } from 'node:crypto'
import { CARE_TEAM_WRITE_PORT } from '../../server/src/modules/identity/ports.ts'
import { diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { exitImpactResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { doctorCompletedCaseDetailSchema, doctorCompletedCaseListSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { expect, openDsapScenario, readDsapPacksAndPrompts, selectDsapPatient, test } from './dsap.fixture.ts'

test.describe.configure({ timeout: 180_000 })

test('W4-8a 门诊医生从当前患者签批照护计划，退出长期管理后保留计划和本次采用', async ({ page, dsapApp }) => {
  const visit = dsapApp.scenarios.cases.epigastricDiabetesRuleOut
  const { runtime, origin } = dsapApp
  const { patientId, caseId } = visit
  await openDsapScenario(page, dsapApp, visit)
  await selectDsapPatient(page, visit)
  const cookie = (await page.context().cookies(origin)).map(entry => `${entry.name}=${entry.value}`).join('; ')
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
  runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
    subjectKind: 'patient', subjectId: patientId, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
  }))
  const base = `${origin}/api/his/v1/patients/${patientId}/disease-pack-bindings`
  const enrolled = await page.request.post(`${base}/confirm`, {
    headers: { origin, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': actor.practitionerRoleId! },
    data: { input: { packId: 'coronary-cad', responsibility: { kind: 'outpatient', id: caseId }, expectedRevision: 0,
      reason: '合成随访', evidence: [{ kind: 'clinician-assessment', note: '合成评估' }] } },
  })
  expect(enrolled.status(), await enrolled.text()).toBe(200)
  const { packs } = await readDsapPacksAndPrompts(page, dsapApp, visit)
  const coronary = packs.packs.find(pack => pack.packId === 'coronary-cad')!
  const popover = page.getByRole('dialog', { name: '专病包' })
  const openPacks = page.getByRole('button', { name: /^专病包 \d+$/ })
  await openPacks.click()
  const block = popover.getByRole('region', { name: coronary.titleZh })
  await block.getByRole('button', { name: '本次采用' }).click()
  await expect(block.getByRole('button', { name: '恢复自动' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popover).toBeHidden()
  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  await patient.locator('summary').filter({ hasText: /^更多$/ }).click()
  const openPlans = patient.getByRole('button', { name: '照护计划', exact: true })
  await openPlans.click()
  const panel = page.getByRole('dialog', { name: '照护计划', exact: true })
  const add = panel.getByRole('group', { name: /冠心病出院与门诊二级预防/ })
    .getByRole('button', { name: '加入计划', exact: true })
  await add.click()
  await expect(add).toBeDisabled()
  await panel.getByLabel('个体目标（每行一项）').fill('合成个体随访目标')
  await panel.getByRole('button', { name: '保存并预演' }).click()
  await expect(panel.getByText('预演通过 · 1 份计划将同时生效')).toBeVisible()
  const sign = panel.getByRole('button', { name: '本人签批照护计划' })
  await expect(sign).toHaveAttribute('data-agent-responsibility', '')
  const signed = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/sign'))
  await sign.click()
  const receipt = signClinicalChangesetResponseSchema.parse(await (await signed).json())
  expect(receipt.data.outcome).toBe('committed')
  const planId = receipt.effects.find(effect => effect.reference.startsWith('CarePlan/'))!.reference.split('/')[1]!
  await expect(panel.getByText('计划已生效')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await openPacks.click()
  const impact = page.waitForResponse(response => response.url() === `${base}/coronary-cad/exit-impact`)
  await popover.locator('section').filter({ hasText: `${coronary.titleZh} · 长期管理中` }).getByRole('button', { name: '退出长期管理' }).click()
  expect(exitImpactResponseSchema.parse(await (await impact).json()).plans).toMatchObject([
    { planId, version: '1', status: 'active', packVersion: coronary.version, responsibility: { organizationId: actor.organizationId } },
  ])
  await expect(popover.getByText(`${planId} · active · 版本 1 · 包 ${coronary.version} · ${actor.organizationId}`)).toBeVisible()
  await popover.getByLabel('退出理由').fill('合成转诊交接')
  await popover.getByRole('button', { name: '本人确认退出' }).click()
  await expect(popover.getByText(/已退出长期管理/)).toBeVisible()
  await expect(block.getByRole('button', { name: '本次停用' })).toBeVisible()
  await page.keyboard.press('Escape')
  await openPlans.click()
  await panel.locator('summary').filter({ hasText: 'active · 第 1 版' }).click()
  await expect(panel.getByText(`${planId} ·`, { exact: false })).toBeVisible()
  await expect(panel.getByText(/合成个体随访目标/)).toBeVisible()
})

for (const adopted of [true, false]) test(adopted
  ? '门诊退出长期管理：先看影响再本人确认，不改变本次采用'
  : '门诊退出长期管理：未明确采用时移除本次建议及提示', async ({ page, dsapApp }) => {
  const visit = dsapApp.scenarios.cases.epigastricDiabetesRuleOut
  const { runtime, origin } = dsapApp
  await openDsapScenario(page, dsapApp, visit)
  await selectDsapPatient(page, visit)
  const cookie = (await page.context().cookies(origin)).map(entry => `${entry.name}=${entry.value}`).join('; ')
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
  const { patientId, caseId } = visit
  runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
    subjectKind: 'patient', subjectId: patientId, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
  }))
  const base = `${origin}/api/his/v1/patients/${patientId}/disease-pack-bindings`
  const enrolled = await page.request.post(`${base}/confirm`, {
    headers: { origin, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': actor.practitionerRoleId! },
    data: { input: { packId: 'coronary-cad', responsibility: { kind: 'outpatient', id: caseId }, expectedRevision: 0,
      reason: '医生确认入组', evidence: [{ kind: 'clinician-assessment', note: '核对合成病史' }] } },
  })
  expect(enrolled.status(), await enrolled.text()).toBe(200)
  const read = () => readDsapPacksAndPrompts(page, dsapApp, visit)
  const choices = ({ packs }: Awaited<ReturnType<typeof read>>) => packs.packs.map(pack =>
    [pack.packId, pack.activationStatus, pack.manualOverride, pack.manualOverrideVersion, pack.bindingStatus, pack.version])
  const initial = await read()
  const coronary = initial.packs.packs.find(pack => pack.packId === 'coronary-cad')!
  expect(coronary).toMatchObject({ activationStatus: 'inactive', manualOverride: null, bindingStatus: 'suggested' })
  expect(coronary.manualOverrideVersion).toBeGreaterThan(0)
  await page.getByRole('button', { name: '专病包 1' }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  await expect(dialog.getByRole('button', { name: '本次停用' }).first()).toBeVisible()
  const block = dialog.getByRole('region', { name: coronary.titleZh })
  await expect(block.getByText('建议采用')).toBeVisible()
  await expect(block.getByRole('button', { name: '本次停用' })).toBeVisible()
  if (adopted) {
    await block.getByRole('button', { name: '本次停用' }).click()
    await block.getByRole('button', { name: '确认关闭' }).click()
    await block.getByRole('button', { name: '恢复自动' }).click()
    await block.getByRole('button', { name: '本次采用' }).click()
    await expect(block.getByRole('button', { name: '恢复自动' })).toBeVisible()
    await expect(page.getByRole('button', { name: '专病包 2' })).toBeVisible()
  }
  const before = choices(await read())
  if (adopted) expect(before).toContainEqual(['coronary-cad', 'active', 'enabled', coronary.manualOverrideVersion + 3, 'adopted', coronary.version])
  await dialog.locator('section').filter({ hasText: `${coronary.titleZh} · 长期管理中` })
    .getByRole('button', { name: '退出长期管理' }).click()
  await expect(dialog.getByText('无受影响计划')).toBeVisible()
  const confirm = dialog.getByRole('button', { name: '本人确认退出' })
  await expect(confirm).toBeDisabled()
  await expect(confirm).toHaveAttribute('data-agent-responsibility', '')
  await dialog.getByLabel('退出理由').fill('合成转诊交接')
  const response = page.waitForResponse(result => result.url() === `${base}/exit`)
  await confirm.click()
  expect((await response).status()).toBe(200)
  await expect(dialog.getByText(/已退出长期管理/)).toBeVisible()
  await expect(dialog.getByText('合成转诊交接')).toBeVisible()
  const after = await read()
  if (adopted) {
    expect(choices(after)).toEqual(before)
    await expect(block.getByRole('button', { name: '本次停用' })).toBeVisible()
    await expect(page.getByRole('button', { name: '专病包 2' })).toBeVisible()
  } else {
    expect(choices(after)).toEqual(before.filter(([id]) => id !== 'coronary-cad'))
    expect(after.prompts.cards.filter(card => card.packId === 'coronary-cad')).toEqual([])
    await expect(block).toHaveCount(0)
    await expect(page.getByRole('button', { name: '专病包 1' })).toBeVisible()
  }
})

function barrier() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

for (const width of [1280, 390]) test(`血脂比较与来源展开：${width}px 真实弹层保留数值、时间和版本且不跨包重复`, async ({ page, dsapApp }) => {
  await page.setViewportSize({ width, height: 900 })
  const visit = dsapApp.scenarios.cases.epigastricDiabetesRuleOut
  const { runtime } = dsapApp
  const scope = runtime.database.driver.prepare(
    "SELECT workspace_id AS workspaceId, epoch FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
  ).get() as { epoch: string; workspaceId: string }
  const ids = [randomUUID(), randomUUID()]
  for (const [index, value, measuredAt] of [[0, 3.6, '2026-08-20T00:00:00Z'], [1, 1.3, '2026-08-24T00:00:00Z']] as const) {
    runtime.fhir.create(scope, {
      resourceType: 'Observation', id: ids[index]!, status: 'final',
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', system: 'http://loinc.org', display: 'LDL-C' }] },
      subject: { reference: `Patient/${visit.patientId}` }, encounter: { reference: `Encounter/${visit.encounterId}` },
      effectiveDateTime: measuredAt, valueQuantity: { value, unit: 'mmol/L' },
    })
  }
  const original = runtime.fhir.read(scope, 'Observation', ids[1]!)
  runtime.fhir.update(scope, { ...original, status: 'corrected', valueQuantity: { value: 1.25, unit: 'mmol/L' } }, original.meta!.versionId!)
  const queue = barrier()
  const detail = barrier()
  const defaultVisit = dsapApp.scenarios.cases.highRiskNstemi
  let queuePending = false
  let detailPending = false
  let detailReleased = false
  try {
  await page.route(url => url.pathname === '/api/his/v1/doctor/queue' && url.searchParams.get('view') === 'active', async route => {
    const response = await route.fetch()
    const data = doctorQueueSchema.parse(await response.json())
    // 固定另一位合成患者排首位，避免默认患者恰好就是目标患者。
    const items = data.items.sort((a, b) => Number(b.caseId === defaultVisit.caseId) - Number(a.caseId === defaultVisit.caseId))
    expect(items[0]?.caseId).toBe(defaultVisit.caseId)
    queuePending = true
    await queue.ready
    await route.fulfill({ response, json: { ...data, items } })
  })
  await page.route(url => url.pathname === `/api/his/v1/doctor/cases/${encodeURIComponent(defaultVisit.caseId)}`, async route => {
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    detailPending = true
    await detail.ready
    await route.fulfill({ response })
    detailReleased = true
  })
  if (width === 390) queue.release()
  await openDsapScenario(page, dsapApp, visit, [visit])
  await expect.poll(() => queuePending).toBe(true)
  if (width === 390) await expect.poll(() => detailPending).toBe(true)
  // 宽屏队列展开后病例仍可能在加载，只有开关能区分加载与收起。
  const queueToggle = page.getByRole('button', { name: /^(展开|收起)队列$/ })
  if (width === 1280) {
    await expect(queueToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('button', { name: `选择病例 ${visit.patientName}`, exact: true })).toHaveCount(0)
  }
  if (await queueToggle.getAttribute('aria-expanded') === 'false') {
    await page.getByRole('button', { name: '展开队列', exact: true }).click()
  }
  if (width === 1280) queue.release()
  await expect.poll(() => detailPending).toBe(true)
  await selectDsapPatient(page, visit)
  const currentPatient = page.getByRole('region', { name: '当前患者', exact: true })
    .getByRole('heading', { name: visit.patientName, exact: true })
  await expect(currentPatient).toBeVisible()
  detail.release()
  await expect.poll(() => detailReleased).toBe(true)
  await expect(currentPatient).toBeVisible()
  const { packs, prompts } = await readDsapPacksAndPrompts(page, dsapApp, visit)
  const coronary = packs.packs.find(pack => pack.packId === 'coronary-cad')!
  const comparison = coronary.comparisons?.[0]
  expect(comparison).toMatchObject({ packId: 'coronary-cad', packVersion: coronary.version,
    contentHash: expect.stringMatching(/^[a-f0-9]{64}$/), operatorId: 'ldl-comparison', operatorVersion: 1,
    result: { kind: 'comparison', delta: -2.35,
    baseline: { value: 3.6 }, latest: { value: 1.25 }, unit: 'mmol/L' } })
  expect(comparison?.basedOnFactVersions.map(ref => [ref.recordId, ref.recordVersion])).toEqual([[ids[0], '1'], [ids[1], '2']])
  const comparisonCards = prompts.cards.filter(card => card.category === 'longitudinal-comparison')
  expect(comparisonCards).toHaveLength(1)
  expect(comparisonCards[0]!.longitudinalComparison!.operatorResult).toEqual(comparison)
  await page.getByRole('button', { name: /^专病包 2$/ }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  const block = dialog.getByRole('region', { name: coronary.titleZh })
  await expect(block.getByText('3.6 → 1.25 mmol/L', { exact: true })).toBeVisible()
  await expect(block.getByText('下降 2.35 mmol/L', { exact: true })).toBeVisible()
  for (const time of ['2026-08-20T00:00:00.000Z', '2026-08-24T00:00:00.000Z']) await expect(block.locator(`time[datetime="${time}"]`).first()).toBeVisible()
  const sources = block.locator('[data-pack-comparison] details')
  await expect(sources).not.toHaveAttribute('open')
  await sources.locator('summary').click()
  await expect(sources).toHaveAttribute('open', '')
  await expect(sources.getByText(coronary.titleZh, { exact: true })).toBeVisible()
  await expect(sources.getByText('基线检验结果 · 版本 1', { exact: true })).toBeVisible()
  await expect(sources.getByText('复查检验结果 · 版本 2', { exact: true })).toBeVisible()
  for (const time of ['2026-08-20T00:00:00.000Z', '2026-08-24T00:00:00.000Z']) await expect(sources.locator(`time[datetime="${time}"]`)).toBeVisible()
  for (const internal of [`coronary-cad@${comparison!.packVersion}`, 'ldl-comparison@1', comparison!.contentHash, ...ids]) {
    await expect(dialog).not.toContainText(internal)
  }
  await expect(block.locator('[data-pack-comparison]').getByText(/达标|1\.4/)).toHaveCount(0)
  for (const pack of packs.packs.filter(pack => pack.activationStatus === 'active' && pack.packId !== 'coronary-cad')) {
    await expect(dialog.getByRole('region', { name: pack.titleZh }).locator('[data-pack-comparison]')).toHaveCount(0)
  }
  await expect.poll(() => dialog.evaluate(element => ({ left: element.getBoundingClientRect().left >= 0,
    right: element.getBoundingClientRect().right <= window.innerWidth, overflow: element.scrollWidth > element.clientWidth })))
    .toEqual({ left: true, right: true, overflow: false })
  } finally {
    queue.release()
    detail.release()
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  }
})

test('门诊双包：关闭一个包展示可选说明并恢复自动，接口留下回执与版本，按钮计数随之变化', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut, [epigastricDiabetesRuleOut])
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  const before = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const active = before.packs.packs.filter(pack => pack.activationStatus === 'active')
  expect(active).toHaveLength(2)

  const button = page.getByRole('button', { name: /^专病包 2$/ })
  await expect(button).toBeVisible()
  await button.click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  for (const pack of active) {
    const block = dialog.getByRole('region', { name: pack.titleZh })
    await expect(block).toBeVisible()
    await expect(block.getByText(pack.matchedTriggers[0]!.factSummaryZh ?? pack.matchedTriggers[0]!.descriptionZh)).toBeVisible()
  }
  // 不显示关闭人和时间。
  await expect(dialog.getByText(/\d{2}:\d{2} 关闭/)).toHaveCount(0)

  const first = active[0]!
  const firstBlock = dialog.getByRole('region', { name: first.titleZh })
  await firstBlock.getByRole('button', { name: '本次停用', exact: true }).click()
  await firstBlock.getByLabel('关闭说明（选填）').fill('本次就诊不需要该专病包')
  const closed = page.waitForResponse(response => response.url().endsWith(`/disease-packs/${first.packId}/toggle`) && response.request().method() === 'POST')
  await firstBlock.getByRole('button', { name: '确认关闭' }).click()
  const closeBody = await (await closed).json() as { auditId: string; data: { manualOverride: string; manualOverrideNote?: string; manualOverrideVersion: number } }
  expect(closeBody.auditId).not.toBe('')
  expect(closeBody.data).toMatchObject({ manualOverride: 'disabled', manualOverrideNote: '本次就诊不需要该专病包', manualOverrideVersion: first.manualOverrideVersion + 1 })
  await expect(page.getByRole('button', { name: /^专病包 1$/ })).toBeVisible()
  await expect(firstBlock.getByText('已关闭', { exact: true })).toBeVisible()
  await expect(firstBlock.getByText('本次就诊不需要该专病包')).toBeVisible()
  const afterClose = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  expect(afterClose.packs.packs.find(pack => pack.packId === first.packId)).toMatchObject({
    activationStatus: 'inactive',
    manualOverride: 'disabled',
    manualOverrideNote: '本次就诊不需要该专病包',
  })

  const restored = page.waitForResponse(response => response.url().endsWith(`/disease-packs/${first.packId}/toggle`) && response.request().method() === 'POST')
  await firstBlock.getByRole('button', { name: '恢复自动', exact: true }).click()
  expect(((await (await restored).json()) as { data: { activationStatus: string; manualOverride: string | null; manualOverrideVersion: number } }).data)
    .toMatchObject({ activationStatus: 'inactive', bindingStatus: 'suggested', manualOverride: null, manualOverrideVersion: first.manualOverrideVersion + 2 })
  await expect(firstBlock.getByText('建议采用')).toBeVisible()
  await expect(page.getByRole('button', { name: /^专病包 1$/ })).toBeVisible()
  await firstBlock.getByRole('button', { name: '本次采用' }).click()
  await expect(page.getByRole('button', { name: /^专病包 2$/ })).toBeVisible()
  await expect(firstBlock.getByText('本次就诊不需要该专病包')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: /^专病包 2$/ })).toBeFocused()
})

test('门诊手动启用：聚焦备注与滚动不闪关且粘附按钮、慢提示卡不阻塞收起、展示手动小标签并可恢复自动', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut, [epigastricDiabetesRuleOut])
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  const before = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const candidate = before.packs.packs.find(pack => pack.activationStatus === 'inactive' && pack.status === 'active')
  expect(candidate).toBeDefined()

  const trigger = page.getByRole('button', { name: /^专病包 2$/ })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  await dialog.getByRole('button', { name: /手动启用其他专病包/ }).click()
  await dialog.getByRole('radio', { name: candidate!.titleZh }).click()

  // 聚焦备注输入框并触发外层滚动，弹层保持打开并紧贴按钮下方
  const noteInput = dialog.getByLabel('启用说明（选填）')
  await noteInput.click()
  await noteInput.fill('临床怀疑相关风险需关注')
  await page.evaluate(() => { window.dispatchEvent(new Event('scroll')) })
  await expect(dialog).toBeVisible()
  const [btnBox, dlgBox] = await Promise.all([trigger.boundingBox(), dialog.boundingBox()])
  expect(btnBox).not.toBeNull()
  expect(dlgBox).not.toBeNull()
  expect(Math.abs(dlgBox!.y - (btnBox!.y + btnBox!.height + 4))).toBeLessThanOrEqual(6)

  // 拦截后续 clinical-prompts 慢查询：启用提交后表单必须立即收起、计数立即更新，不等慢查询
  let releasePrompts!: () => void
  const holdPrompts = new Promise<void>(resolve => { releasePrompts = resolve })
  let heldPromptsCount = 0
  const promptsPattern = `**/api/his/v1/doctor/cases/${epigastricDiabetesRuleOut.caseId}/clinical-prompts*`
  await page.route(promptsPattern, async route => {
    heldPromptsCount += 1
    await holdPrompts
    await route.continue()
  })

  try {
    const enabledRes = page.waitForResponse(
      response => response.url().endsWith(`/disease-packs/${candidate!.packId}/toggle`) && response.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: '启用', exact: true }).click()
    const enabledJson = await (await enabledRes).json() as { data: { manualOverride: string; manualOverrideNote?: string } }
    expect(enabledJson.data).toMatchObject({ manualOverride: 'enabled', manualOverrideNote: '临床怀疑相关风险需关注' })

    // 慢提示卡尚未放行时，按钮计数与表单收起已经完成
    await expect(page.getByRole('button', { name: /^专病包 3$/ })).toBeVisible()
    await expect(dialog.getByLabel('启用说明（选填）')).toHaveCount(0)
    const block = dialog.getByRole('region', { name: candidate!.titleZh })
    await expect(block.getByText('手动', { exact: true })).toBeVisible()
    await expect(block.getByText('临床怀疑相关风险需关注')).toBeVisible()
    await expect(block.getByText('为什么启用')).toHaveCount(0)
    await expect.poll(() => heldPromptsCount).toBeGreaterThan(0)
  } finally {
    releasePrompts()
    await page.unrouteAll({ behavior: 'wait' })
  }

  // 点击恢复自动，未自动命中的包干净收起且不残留「已关闭」
  const block = dialog.getByRole('region', { name: candidate!.titleZh })
  const restored = page.waitForResponse(
    response => response.url().endsWith(`/disease-packs/${candidate!.packId}/toggle`) && response.request().method() === 'POST',
  )
  await block.getByRole('button', { name: '恢复自动', exact: true }).click()
  expect(((await (await restored).json()) as { data: { activationStatus: string; manualOverride: string | null } }).data)
    .toMatchObject({ activationStatus: 'inactive', manualOverride: null })
  await expect(page.getByRole('button', { name: /^专病包 2$/ })).toBeVisible()
  await expect(dialog.getByRole('region', { name: candidate!.titleZh })).toHaveCount(0)
})

test('孕妇胸痛：按钮显示超出范围，弹层写明命中的条件', async ({ page, dsapApp }) => {
  const { pregnantChestPain } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, pregnantChestPain)
  await selectDsapPatient(page, pregnantChestPain)
  const { packs } = await readDsapPacksAndPrompts(page, dsapApp, pregnantChestPain)
  const outOfScope = packs.packs.filter(pack => pack.activationStatus === 'inapplicable')
  expect(outOfScope.length).toBeGreaterThan(0)
  await page.getByRole('button', { name: '专病包 · 超出范围' }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  for (const pack of outOfScope) {
    const block = dialog.getByRole('region', { name: pack.titleZh })
    await expect(block.getByText('超出范围', { exact: true })).toBeVisible()
    await expect(block.getByText(pack.matchedInapplicables[0]!.factSummaryZh ?? pack.matchedInapplicables[0]!.descriptionZh, { exact: false })).toBeVisible()
  }
})

test('回看已完诊病例：只读，显示就诊当时的知识版本，可用最新知识重看', async ({ page, dsapApp }) => {
  const { highRiskNstemi } = dsapApp.scenarios.cases
  const { replayAsOf } = dsapApp.scenarios
  const detail = doctorCompletedCaseDetailSchema.parse({
    caseId: highRiskNstemi.caseId, clinicalDocuments: [], completedAt: replayAsOf,
    encounter: { id: highRiskNstemi.encounterId, status: 'completed', versionId: '1' },
    laboratoryRequests: [],
    patient: { id: highRiskNstemi.patientId, identifier: 'SYNTHETIC-REPLAY', name: highRiskNstemi.patientName, synthetic: true, versionId: '1' },
    timeline: [],
  })
  await page.route('**/api/his/v1/doctor/completed-cases?*', route => route.fulfill({ json: doctorCompletedCaseListSchema.parse({
    items: [{ caseId: detail.caseId, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '1', patient: detail.patient }],
    page: 1, pageSize: 20, total: 1,
  }) }))
  await page.route(`**/api/his/v1/doctor/completed-cases/${detail.caseId}`, route => route.fulfill({ json: detail }))
  await openDsapScenario(page, dsapApp, highRiskNstemi, [highRiskNstemi])
  await page.getByRole('tab', { name: '完诊', exact: true }).click()
  await page.getByRole('button', { name: `查看病例 ${highRiskNstemi.patientName}`, exact: true }).click()
  const replay = await readDsapPacksAndPrompts(page, dsapApp, highRiskNstemi, `timing=encounter-open&asOf=${encodeURIComponent(replayAsOf)}&reevaluateWithLatestKnowledge=true`)
  // Other packs may also have knowledge effective by then; t2dm-renal-care only takes effect on 2026-08-01.
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).toMatchObject({ 'coronary-cad': '2026.06.v1' })
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).not.toHaveProperty('t2dm-renal-care')
  const latestVersion = replay.prompts.historicalReplay!.latestSnapshotVersions['coronary-cad']!

  await page.getByRole('button', { name: /^专病包 \d+$/ }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  await expect(dialog.getByText('就诊当时 2026.06.v1')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '本次停用', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /手动启用/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: '用最新知识重看' }).click()
  await expect(dialog.getByText(`最新 ${latestVersion}`)).toBeVisible()
  const changed = (replay.prompts.reevaluateDiffs ?? []).filter(diff => diff.diffStatus !== 'unchanged')
  for (const diff of changed) await expect(dialog.getByText(new RegExp(`(新增|退役|更新)：${diff.summary.slice(0, 8)}`))).toBeVisible()
  await dialog.getByRole('button', { name: '回到当时' }).click()
  await expect(dialog.getByText('就诊当时 2026.06.v1')).toBeVisible()
})

test('门诊停用回执晚到时不覆盖新患者的选择和焦点', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut: first, highRiskNstemi: second } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, first, [first, second])
  await selectDsapPatient(page, first)
  const path = (id: string) => `/api/his/v1/outpatient/cases/${id}/disease-packs/coronary-cad/toggle`
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let committed = false
  await page.route(`**${path(first.caseId)}`, async route => {
    const response = await route.fetch()
    committed = true
    await hold
    await route.fulfill({ response })
  })
  const dialog = page.getByRole('dialog', { name: '专病包' })
  const disable = async (visit: typeof first, note: string) => {
    const { packs } = await readDsapPacksAndPrompts(page, dsapApp, visit)
    const pack = packs.packs.find(row => row.packId === 'coronary-cad')!
    await page.getByRole('button', { name: /^专病包 \d+$/ }).click()
    const block = dialog.getByRole('region', { name: pack.titleZh })
    await block.getByRole('button', { name: '本次停用' }).click()
    await block.getByLabel('关闭说明（选填）').fill(note)
    await block.getByRole('button', { name: '确认关闭' }).click()
  }
  const late = page.waitForResponse(response => response.url().endsWith(path(first.caseId)))
  const restore = dialog.getByRole('button', { name: '恢复自动' })
  try {
    await disable(first, '第一位患者停用')
    await expect.poll(() => committed).toBe(true)
    await page.keyboard.press('Escape')
    await selectDsapPatient(page, second)
    const newer = page.waitForResponse(response => response.url().endsWith(path(second.caseId)))
    await disable(second, '第二位患者停用')
    expect(diseasePackToggleResponseSchema.parse(await (await newer).json()).data.manualOverrideNote).toBe('第二位患者停用')
    await expect(dialog.getByText('第二位患者停用')).toBeVisible()
    await restore.focus()
  } finally { release() }
  expect(diseasePackToggleResponseSchema.parse(await (await late).json()).data.manualOverrideNote).toBe('第一位患者停用')
  await expect(restore).toBeFocused()
  await expect(dialog.getByText('第一位患者停用')).toHaveCount(0)
  await expect(dialog.getByText('第二位患者停用')).toBeVisible()
})

test('门诊切换页签时专病包重取，且不轮询', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  const packsPath = `/api/his/v1/outpatient/cases/${epigastricDiabetesRuleOut.caseId}/disease-packs`
  let reads = 0
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === packsPath) reads += 1 })
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut)
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  await expect(page.getByRole('button', { name: /^专病包 \d+$/ })).toBeVisible()
  await expect.poll(() => reads).toBeGreaterThan(0)
  await page.waitForTimeout(500)
  const before = reads
  await page.getByRole('tab', { name: /^处方/ }).click()
  await expect.poll(() => reads, { message: '切换页签后重取' }).toBeGreaterThan(before)
  // 每个已挂载的读取方各重取一次（头部按钮与检验、诊断页各一份），之后静置不再增加。
  await page.waitForTimeout(1_000)
  const settled = reads
  await page.waitForTimeout(6_000)
  expect(reads).toBe(settled)
})

test('住院头部专病包：在院医生可查看启停与切页刷新，病区护士与病案人员只读可见', async ({ page, dsapApp }) => {
  const { highRiskNstemiInpatient } = dsapApp.scenarios.cases
  const packsPath = `/api/his/v1/inpatient/admissions/${highRiskNstemiInpatient.caseId}/disease-packs`
  let reads = 0
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === packsPath) reads += 1 })

  await openDsapScenario(page, dsapApp, highRiskNstemiInpatient, [highRiskNstemiInpatient])
  await selectDsapPatient(page, highRiskNstemiInpatient)
  const before = await readDsapPacksAndPrompts(page, dsapApp, highRiskNstemiInpatient)
  const active = before.packs.packs.filter(pack => pack.activationStatus === 'active')
  expect(active.length).toBeGreaterThan(0)

  const alertsRow = page.locator('.clinmesh-inpatient-head-alerts')
  const trigger = alertsRow.getByRole('button', { name: new RegExp(`^专病包 ${active.length}$`) })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  const first = active[0]!
  const block = dialog.getByRole('region', { name: first.titleZh })
  await expect(block).toBeVisible()
  await block.getByRole('button', { name: '关闭', exact: true }).click()
  await block.getByLabel('关闭说明（选填）').fill('住院已安排专科会诊')
  await block.getByRole('button', { name: '确认关闭' }).click()
  await expect(alertsRow.getByRole('button', { name: new RegExp(`^专病包 ${active.length - 1}$`) })).toBeVisible()
  await expect(block.getByText('住院已安排专科会诊')).toBeVisible()

  await block.getByRole('button', { name: '恢复自动', exact: true }).click()
  await expect(block.getByText('建议采用')).toBeVisible()
  await block.getByRole('button', { name: '本次采用' }).click()
  await expect(alertsRow.getByRole('button', { name: new RegExp(`^专病包 ${active.length}$`) })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // 切换住院阶段页签时重取专病包（当前默认停留在有待办的「检查检验」，切到「诊断医嘱」）
  const readsBeforeTab = reads
  await page.getByRole('tab', { name: /^诊断医嘱/ }).click()
  await expect.poll(() => reads, { message: '住院切换阶段后重取专病包' }).toBeGreaterThan(readsBeforeTab)

  // 病区护士与病案人员：只读可见，无写入控件
  for (const role of ['ward-nurse', 'medical-records'] as const) {
    await page.request.post(`${dsapApp.origin}/api/auth/sign-out`, { headers: { origin: dsapApp.origin } })
    const signIn = await page.request.post(`${dsapApp.origin}/api/auth/sign-in/email`, {
      data: { email: `${role}@demo.clinmesh.local`, password: dsapApp.password },
      headers: { origin: dsapApp.origin },
    })
    expect(signIn.status()).toBe(200)
    await page.goto(`${dsapApp.origin}/inpatient`)
    await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
    await selectDsapPatient(page, highRiskNstemiInpatient)
    const readonlyTrigger = page.locator('.clinmesh-inpatient-head-alerts').getByRole('button', { name: new RegExp(`^专病包 ${active.length}$`) })
    await expect(readonlyTrigger).toBeVisible()
    await readonlyTrigger.click()
    const readonlyDialog = page.getByRole('dialog', { name: '专病包' })
    await expect(readonlyDialog.getByRole('region', { name: first.titleZh })).toBeVisible()
    await expect(readonlyDialog.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0)
    await expect(readonlyDialog.getByRole('button', { name: /手动启用/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
})
