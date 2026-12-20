import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getRequestListener } from '@hono/node-server'
import { expect, test } from '@playwright/test'
import { build } from 'vite'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { workItemListOutput, workItemOutreachListOutput, workItemReadOutput } from '@clinmesh/contracts/care-work-item'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { verifyPatientEntry } from '../../../scripts/verify/patient-entry.ts'
import { getPresetDefaultEnabledModuleIds } from '../../server/src/kernel/module-catalog.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { CARE_TEAM_WRITE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../../server/src/modules/identity/ports.ts'
import { createClinMeshRuntime } from '../../server/src/runtime.ts'
import { createFollowupNurseAccountFixture } from '../../server/tests/fixtures/followup-nurse.ts'
import { PRESET_SMOKE_PASSWORD } from '../../server/tests/fixtures/preset-smoke.ts'

test.describe.configure({ timeout: 180_000 })

test('W4-13a 患者端中文 H5 /p/followup 移动微信与平板视口全链路：出生日期核对、AI 同意、常规与红旗回复、转人工与两级退订', async ({ browser }, testInfo) => {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-e2e-followup-h5-'))
  const patientRoot = testInfo.outputPath('patient')
  await build({
    root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
    envDir: false,
    logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true },
  })
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试端口未就绪')
  const origin = `http://127.0.0.1:${address.port}`

  const runtime = await createClinMeshRuntime({
    databasePath: join(dir, 'main.sqlite'),
    demoPassword: PRESET_SMOKE_PASSWORD,
    migrationMode: 'apply',
    authBaseUrl: origin,
    authSecret: 'e2e-followup-h5-auth-secret-at-least-32-chars',
    cursorSecret: 'e2e-followup-h5-cursor-secret-at-least-32-chars',
    trustedOrigins: [origin, 'http://localhost'],
    skipStartupExamVerification: true,
    patientRoot,
    dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    assembly: {
      preset: 'full-hospital',
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'full-hospital' }),
    },
  })
  server.on('request', getRequestListener(runtime.app.fetch))

  try {
    const login = async (email: string) => {
      const res = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: PRESET_SMOKE_PASSWORD }),
      })
      expect(res.status).toBe(200)
      const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
      const session = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({ cookie }))
      return {
        cookie,
        actor: session.actor,
        headers: { cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId!, origin, 'content-type': 'application/json' },
      }
    }

    const admin = await login('admin@demo.clinmesh.local')
    const doctor = await login('doctor@demo.clinmesh.local')
    const nurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie: admin.cookie,
      adminPractitionerRoleId: admin.actor.practitionerRoleId!,
      departmentId: doctor.actor.organizationId!,
    })
    const nurseHeaders = {
      cookie: nurse.cookie,
      'x-clinmesh-practitioner-role': nurse.practitionerRoleId,
      origin,
      'content-type': 'application/json',
    }
    const post = (headers: Record<string, string>, path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    // 1. 创建合成患者并签批两份生效随访计划（coronary-cad + t2dm-renal-care）
    const patientId = randomUUID()
    const birthDate = '1968-08-18'
    runtime.fhir.forModule('identity').create(doctor.actor, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      birthDate,
      name: [{ text: '合成随访患者' }],
    })
    const source = { subjectKind: 'patient' as const, subjectId: patientId }
    runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(doctor.actor, {
      ...source,
      patientId,
      organizationId: doctor.actor.organizationId!,
      practitionerRoleId: doctor.actor.practitionerRoleId!,
    }))

    const specs = [
      { packId: 'coronary-cad', packVersion: '2026-12-11.r1', decisionId: 'followup.main', goals: ['LDL-C < 1.8 mmol/L'] },
      { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1', decisionId: 'followup.t2dm', goals: ['HbA1c < 7.0%'] },
    ]
    const actions = []
    for (const spec of specs) {
      const base = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
      expect((await post(doctor.headers, `${base}/confirm`, {
        input: { packId: spec.packId, responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '院后随访', evidence: [{ kind: 'clinician-assessment', note: '合成' }] },
      })).status).toBe(200)
      expect((await post(doctor.headers, `${base}/adopt`, {
        input: { ...source, packId: spec.packId, packVersion: spec.packVersion, expectedRevision: 0, reason: '院后随访' },
      })).status).toBe(200)
      const protocol = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(spec.packId, spec.packVersion)!.followUpProtocols[0]!
      actions.push({
        packId: spec.packId,
        packVersion: spec.packVersion,
        kind: 'activate' as const,
        bindingRevision: 1,
        decisionId: spec.decisionId,
        protocol,
        goals: spec.goals,
        reason: '院后随访',
        nurseRoleId: nurse.practitionerRoleId,
        unitPool: true,
      })
    }
    const ed = editClinicalChangesetResponseSchema.parse(await (await post(doctor.headers, '/api/his/v1/clinical-changesets/actions/edit', {
      input: { ...source, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: { patientId, actions } }] }] },
    })).json()).data.changeset
    const groupId = ed.groups[0]!.groupId
    const pv = previewClinicalChangesetSignResponseSchema.parse(await (await post(doctor.headers, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId] },
    })).json())
    const sg = signClinicalChangesetResponseSchema.parse(await (await post(doctor.headers, '/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId], previewDigest: pv.payloadDigest, expectedVersions: pv.expectedVersions },
    })).json())
    const planIds = sg.effects.filter(e => e.reference.startsWith('CarePlan/')).map(e => e.reference.split('/')[1]!)
    const cadPlanId = planIds[0]!
    const t2dmPlanId = planIds[1]!

    // 快进时钟至 T+15 生成多个随访工作项
    const clockCtx = { workspaceId: doctor.actor.workspaceId, epoch: doctor.actor.epoch, scenarioRunId: doctor.actor.scenarioRunId }
    const nowMs = Date.parse(runtime.businessClock.now(clockCtx))
    runtime.businessClock.advanceTo(clockCtx, new Date(nowMs + 15 * 86_400_000).toISOString())
    await runtime.businessClock.waitForDueWork(clockCtx)

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders },
    )).json()).workItems
    const cadT7 = items.find(i => i.carePlanId === cadPlanId && i.timepointId === 't-plus-7')!
    const cadT14 = items.find(i => i.carePlanId === cadPlanId && i.timepointId === 't-plus-14')!
    const t2dmT7 = items.find(i => i.carePlanId === t2dmPlanId && i.timepointId === 't-plus-7')!

    const issueEntryPath = async (workItemId: string) => {
      const res = await post(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
        input: { scopeKind: 'followup', scopeId: workItemId },
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return issueEntryResponseSchema.parse(await res.json()).entryPath!
    }

    const observedScripts = new Set<string>()

    // 2. 移动端微信内置浏览器视口（360×740）：核对出生日期 -> 随访说明同意 -> 常规随访回复（含“记不清”）
    const mobileContext = await browser.newContext({
      viewport: { width: 360, height: 740 },
      hasTouch: true,
      isMobile: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile MicroMessenger/8.0',
    })
    const mobilePage = await mobileContext.newPage()
    mobilePage.on('request', req => {
      const url = new URL(req.url())
      if (url.origin === origin && req.resourceType() === 'script') observedScripts.add(url.pathname)
    })

    const cadT7Path = await issueEntryPath(cadT7.workItemId)
    expect((await post(nurseHeaders, `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/record-contact`, {
      input: {
        expectedRevision: cadT7.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话通知并交付随访链接',
        outcome: 'entry-delivered',
      },
    })).status).toBe(200)

    await mobilePage.goto(origin + cadT7Path)
    await expect(mobilePage.getByLabel('出生日期')).toBeVisible()
    // 地址栏令牌立即擦除，本地存储不含明文令牌
    expect(mobilePage.url()).toBe(`${origin}/p/followup`)
    const tokenValue = cadT7Path.slice(cadT7Path.indexOf('#') + 1)
    const storageDump = await mobilePage.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))
    expect(storageDump).not.toContain(tokenValue)

    // 核对出生日期遇到临时 503 故障时提示“无法完成核对”而非“核对未通过”
    let followupExchangeAttempt = 0
    await mobilePage.route('**/api/patient-channel/exchange', async route => {
      followupExchangeAttempt += 1
      if (followupExchangeAttempt === 1) {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '服务暂不可用' } }),
        })
      }
      return route.fallback()
    })
    await mobilePage.getByLabel('出生日期').fill(birthDate)
    const verifyBtn = mobilePage.getByRole('button', { name: '核对并查看' })
    expect((await verifyBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await verifyBtn.click()
    await expect(mobilePage.getByRole('status')).toContainText('无法完成核对')
    await expect(mobilePage.getByRole('status')).not.toContainText('核对未通过')
    await mobilePage.unrouteAll({ behavior: 'wait' })

    await mobilePage.getByLabel('出生日期').fill(birthDate)
    await verifyBtn.click()

    // 未同意前明确展示院后随访登记说明（规则收集+人工复核）与同意按钮，不展开随访问答提交按钮
    await expect(mobilePage.getByRole('heading', { name: 'ClinMesh 院后随访登记' })).toBeVisible()
    expect(await mobilePage.getByRole('button', { name: '提交随访回复' }).count()).toBe(0)
    expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    // 点击同意 -> 展开当前计划目标与结构化随访卡
    await mobilePage.getByRole('button', { name: '同意并开始随访' }).click()
    await expect(mobilePage.getByText('LDL-C < 1.8 mmol/L')).toBeVisible()
    await expect(mobilePage.getByRole('button', { name: '提交随访回复' })).toBeVisible()

    // 填写常规回复（全部无异常，停药意图选“没有停药或减量想法”，最后一项选“记不清”）
    const groups = mobilePage.locator('fieldset.question')
    const count = await groups.count()
    expect(count).toBe(6)
    let sawDiscontinuationNoOption = false
    for (let index = 0; index < count; index += 1) {
      const group = groups.nth(index)
      if (index === count - 1) {
        await group.getByRole('button', { name: '记不清', exact: true }).click()
      } else if (await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).count() > 0) {
        sawDiscontinuationNoOption = true
        await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).click()
      } else if (await group.getByRole('button', { name: '没有', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '没有', exact: true }).click()
      } else {
        await group.getByRole('button', { name: '按医嘱规律服药', exact: true }).click()
      }
    }
    expect(sawDiscontinuationNoOption).toBe(true)
    await mobilePage.getByRole('button', { name: '提交随访回复' }).click()
    await expect(mobilePage.getByText('本期随访回复已记录')).toBeVisible()
    expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    // 核验服务端落盘外发原始问答与常规分档（不得误升 same-day-manual；因最后一项必答选“记不清”，保持 awaiting-patient 等待补答）
    const cadT7Read = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(cadT7Read.triageResult?.severity).toBe('routine')
    expect(cadT7Read.tier).toBe('routine')
    expect(cadT7Read.status).toBe('awaiting-patient')

    const t7Outreach = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    expect(t7Outreach.attempts.some(a => a.triggerSource === 'patient-channel-reply')).toBe(true)

    // 补充回复：因必答项曾选“记不清”，H5 继续展示待补充表单（仅 1 项），补充后流转为 in-progress 并收起表单
    await expect(mobilePage.getByRole('button', { name: '提交补充回复' })).toBeVisible()
    const supplementalGroups = mobilePage.locator('fieldset.question')
    expect(await supplementalGroups.count()).toBe(1)
    await supplementalGroups.first().getByRole('button', { name: '按医嘱规律服药', exact: true }).click()
    await mobilePage.getByRole('button', { name: '提交补充回复' }).click()
    await expect(mobilePage.getByRole('button', { name: '提交补充回复' })).toHaveCount(0)
    const cadT7AfterSupplement = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(cadT7AfterSupplement.status).toBe('in-progress')
    const t7OutreachAfterSupplement = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    expect(t7OutreachAfterSupplement.attempts.filter(a => a.triggerSource === 'patient-channel-reply')).toHaveLength(2)

    // 3. 同一移动端走红旗场景（在 t2dmT7 上触发红旗症状并验证立即展示线下急诊就医指引）
    const t2dmPath = await issueEntryPath(t2dmT7.workItemId)
    await mobilePage.goto(origin + t2dmPath)
    await mobilePage.getByLabel('出生日期').fill(birthDate)
    await mobilePage.getByRole('button', { name: '核对并查看' }).click()
    await expect(mobilePage.getByText('HbA1c < 7.0%')).toBeVisible()

    const t2dmGroups = mobilePage.locator('fieldset.question')
    const t2dmCount = await t2dmGroups.count()
    for (let index = 0; index < t2dmCount; index += 1) {
      const group = t2dmGroups.nth(index)
      const legend = await group.locator('legend').innerText()
      if (legend.includes('低血糖') || legend.includes('意识') || legend.includes('酮症') || legend.includes('水肿') || index === 0) {
        if (await group.getByRole('button', { name: '有', exact: true }).count() > 0) {
          await group.getByRole('button', { name: '有', exact: true }).click()
          continue
        }
      }
      if (await group.locator('input[type="number"]').count() > 0) {
        await group.locator('input[type="number"]').fill('2.6')
      } else if (await group.getByRole('button', { name: '有', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '有', exact: true }).click()
      } else if (await group.getByRole('button', { name: '存在漏服或未按医嘱', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '存在漏服或未按医嘱', exact: true }).click()
      } else {
        await group.getByRole('button', { name: '没查过', exact: true }).click()
      }
    }
    await mobilePage.getByRole('button', { name: '提交随访回复' }).click()
    await expect(mobilePage.getByRole('alert')).toContainText('急诊')
    const t2dmRead = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${t2dmT7.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(t2dmRead.tier).toBe('urgent-red-flag')
    expect(t2dmRead.status).toBe('pending-escalation')
    await mobileContext.close()

    // 4. 平板视口（820×740）：测量项单位校验与提示 + 转人工（含认领权流转）+ 两级退订确认（① 仅退出本专病随访，② 关闭本院全部自动随访通知）
    expect((await post(nurseHeaders, `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}/claim`, {
      input: { expectedRevision: cadT14.revision },
    })).status).toBe(200)
    const tabletContext = await browser.newContext({ viewport: { width: 820, height: 740 } })
    const tabletPage = await tabletContext.newPage()
    const cadT14Path = await issueEntryPath(cadT14.workItemId)
    await tabletPage.goto(origin + cadT14Path)
    await tabletPage.getByLabel('出生日期').fill(birthDate)
    await tabletPage.getByRole('button', { name: '核对并查看' }).click()
    await expect(tabletPage.getByText('LDL-C < 1.8 mmol/L')).toBeVisible()

    // 填写 cadT14（含血压测量项 mmHg）：首次篡改为不兼容单位 kg 发往真实服务端验证 422 WORK_ITEM_INVALID_UNIT 明确提示，随后正常提交带 mmHg 成功
    const cadT14Groups = tabletPage.locator('fieldset.question')
    const cadT14Count = await cadT14Groups.count()
    for (let index = 0; index < cadT14Count; index += 1) {
      const group = cadT14Groups.nth(index)
      if (await group.locator('input[type="number"]').count() > 0) {
        await group.locator('input[type="number"]').fill('120')
      } else if (await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).click()
      } else if (await group.getByRole('button', { name: '没有', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '没有', exact: true }).click()
      } else if (await group.getByRole('button', { name: '按医嘱规律服药', exact: true }).count() > 0) {
        await group.getByRole('button', { name: '按医嘱规律服药', exact: true }).click()
      } else {
        await group.getByRole('button', { name: '没查过', exact: true }).click()
      }
    }
    let observedMeasurementUnit: string | undefined
    await tabletPage.route('**/api/patient-channel/followup/reply', async route => {
      const payload = route.request().postDataJSON() as {
        idempotencyKey: string
        items: Array<{ answerKind?: string; unit?: string }>
      }
      observedMeasurementUnit = payload.items.find(item => item.answerKind === 'measurement')?.unit
      const tampered = {
        ...payload,
        items: payload.items.map(item => item.answerKind === 'measurement' ? { ...item, unit: 'kg' } : item),
      }
      await route.continue({ postData: JSON.stringify(tampered) })
    })
    await tabletPage.getByRole('button', { name: '提交随访回复' }).click()
    await expect(tabletPage.getByRole('status')).toContainText('不兼容，无法换算')
    expect(observedMeasurementUnit).toBe('mmHg')
    await tabletPage.unrouteAll({ behavior: 'wait' })

    await tabletPage.getByRole('button', { name: '提交随访回复' }).click()
    await expect(tabletPage.getByText('本期随访回复已记录')).toBeVisible()

    // 点击“转人工” -> 验证护士认领权释放并流转给责任医生
    await tabletPage.getByRole('button', { name: '转人工' }).click()
    await expect(tabletPage.getByText(/已为您转接人工随访|已申请转人工随访/).first()).toBeVisible()
    const cadT14AfterHandoff = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(cadT14AfterHandoff.status).toBe('pending-escalation')
    expect(cadT14AfterHandoff.assignedRoleId).toBe(doctor.actor.practitionerRoleId)
    expect(cadT14AfterHandoff.claimedByRoleId).toBeNull()

    // 展开右上角退订菜单 -> ① 仅退出本专病随访（需本人二次确认）
    await tabletPage.getByRole('button', { name: '退订设置' }).click()
    await tabletPage.getByRole('menuitem', { name: '仅退出本专病随访' }).click()
    const withdrawDialog = tabletPage.getByRole('dialog', { name: '确认仅退出本专病随访' })
    await expect(withdrawDialog).toBeVisible()
    await withdrawDialog.getByRole('button', { name: '确认退出本专病随访' }).click()
    await expect(tabletPage.getByRole('heading', { name: '已退出本专病随访' })).toBeVisible()

    // 核验：仅冠心病计划 revoked，糖尿病计划仍 active，全渠道同意仍 consented
    const cadStatus = (runtime.database.driver.prepare('SELECT status FROM care_plan WHERE plan_id=?').get(cadPlanId) as { status: string }).status
    const t2dmStatus = (runtime.database.driver.prepare('SELECT status FROM care_plan WHERE plan_id=?').get(t2dmPlanId) as { status: string }).status
    expect(cadStatus).toBe('revoked')
    expect(t2dmStatus).toBe('active')
    expect(runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).consentState({
      workspaceId: doctor.actor.workspaceId,
      epoch: doctor.actor.epoch,
      patientId,
    }).status).toBe('consented')

    // 展开右上角退订菜单 -> ② 关闭本院全部自动随访通知（需本人二次确认）
    await tabletPage.getByRole('button', { name: '退订设置' }).click()
    await tabletPage.getByRole('menuitem', { name: '关闭本院全部自动随访通知' }).click()
    const optOutDialog = tabletPage.getByRole('dialog', { name: '确认关闭本院全部自动随访通知' })
    await expect(optOutDialog).toBeVisible()
    await optOutDialog.getByRole('button', { name: '确认关闭全部自动通知' }).click()
    await expect(tabletPage.getByText('您已关闭本院全部自动随访通知').first()).toBeVisible()

    expect(runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).consentState({
      workspaceId: doctor.actor.workspaceId,
      epoch: doctor.actor.epoch,
      patientId,
    }).status).toBe('opted-out')
    await tabletContext.close()

    // 5. 验证患者端包边界模块清单与首屏 gzip 体积预算 ≤ 1,000,000 B
    verifyPatientEntry(patientRoot, [...observedScripts])
  } finally {
    server.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
