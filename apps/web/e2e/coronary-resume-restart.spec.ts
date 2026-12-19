import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'

async function login(page: Page, password: string, email: string) {
  await page.getByLabel('账户邮箱').fill(email)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

test.use({ timezoneId: 'America/Los_Angeles' })

test('DR-11 医生站同人同例继续上次与有未完成事项时的重新开始确认流程', async ({ page, browserApp }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(browserApp.origin + '/consultation')
  await login(page, browserApp.password, 'doctor@demo.clinmesh.local')

  // 1) 首次启动病例二（林婉清）并开始首诊
  const openGoldenCase = page.getByRole('button', { name: '选择黄金案例' })
  await openGoldenCase.click()
  const entry = page.getByRole('region', { name: '黄金案例' })
  await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
  await entry.getByRole('button', { name: /病例二/ }).click()
  await entry.getByRole('button', { name: '开始体验', exact: true }).click()

  const startFirstVisit = page.getByRole('button', { name: '开始首诊', exact: true })
  await expect(startFirstVisit).toBeVisible()
  await startFirstVisit.click()
  await expect(startFirstVisit).toHaveCount(0)
  await expect(page.getByRole('region', { name: '当前患者' })).toBeVisible()

  // 2) 通过真实接口构造第 1 版已签署病历 + 第 2 版未签署草稿 + 在途检查，使未完成事项真实落库
  const activeRes = await page.request.get(`${browserApp.origin}/api/sim/v1/synthetic-cases/golden-pack/active`)
  expect(activeRes.status()).toBe(200)
  const activeRuns = await activeRes.json() as Array<{ startedAt: string; draftId: string; outpatientCaseId: string; encounterId: string }>
  const runB = activeRuns.find(item => item.draftId === 'chest-b')
  expect(runB?.outpatientCaseId).toBeTruthy()
  const caseId = runB!.outpatientCaseId
  const encounterId = runB!.encounterId

  const sessionRes = await page.request.get(`${browserApp.origin}/api/auth/context`)
  expect(sessionRes.status()).toBe(200)
  const sessionData = await sessionRes.json() as { actor: { practitionerRoleId: string } }
  const practitionerRoleId = sessionData.actor.practitionerRoleId

  const apiPost = (url: string, body: unknown, method: 'POST' | 'PUT' = 'POST') =>
    page.request.fetch(`${browserApp.origin}${url}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: browserApp.origin,
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': practitionerRoleId,
      },
      data: JSON.stringify(body),
    })

  const detail1 = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${caseId}`)).json(),
  )
  const baseDoc = {
    chiefComplaint: '近两周快步走或爬楼梯后偶感胸口发闷，休息数分钟可缓解。',
    historyOfPresentIllness: '患者近两周活动后偶感前胸闷胀，每次持续约 3-4 分钟，休息后缓解。',
    priorMedicalHistory: '否认高血压、糖尿病病史。',
    familyHistory: '否认早发冠心病家族史。',
    allergyHistory: '否认药物过敏史。',
    menstrualHistory: '月经规律。',
    obstetricHistory: '已婚已育。',
    physicalExamination: '体温 36.7℃，脉搏 76 次/分，血压 122/80 mmHg，心肺听诊无异常。',
    auxiliaryExamination: '外院冠脉 CTA 提示未见明显狭窄（原件待核验）。',
    assessment: '活动后胸闷待查，需完善基础评估。',
    disposition: '完善 12 导联心电图检查。',
    followUp: '报告回报后复核。',
  }

  // 签署第 1 版病历
  const draft1Res = await apiPost(`/api/his/v1/encounters/${encounterId}/clinical-document/draft`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detail1.encounter.versionId },
    input: { expectedDraftVersion: detail1.clinicalDocument?.draft?.version ?? 0, document: baseDoc },
  }, 'PUT')
  expect(draft1Res.status(), await draft1Res.text()).toBe(200)
  const draft1Version = (await draft1Res.json()).data.draftVersion as number

  const preview1Res = await apiPost(`/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detail1.encounter.versionId },
    input: { expectedDraftVersion: draft1Version },
  })
  expect(preview1Res.status(), await preview1Res.text()).toBe(200)
  const preview1 = (await preview1Res.json()).data as { previewId: string; commitToken: string }

  const sign1Res = await apiPost(`/api/his/v1/encounters/${encounterId}/clinical-document/actions/sign`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detail1.encounter.versionId },
    input: { previewId: preview1.previewId, commitToken: preview1.commitToken },
  })
  expect(sign1Res.status(), await sign1Res.text()).toBe(200)

  // 确认初步主诊断以满足开单前提
  const detailAfterDoc = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${caseId}`)).json(),
  )
  const diagDraftRes = await apiPost(`/api/his/v1/encounters/${encounterId}/diagnosis/draft`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detailAfterDoc.encounter.versionId },
    input: {
      expectedDraftVersion: detailAfterDoc.diagnosis?.draftVersion ?? 0,
      entries: [{
        catalogItemId: 'diagnosis-coronary-heart-disease',
        role: 'primary',
        verificationStatus: 'provisional',
      }],
    },
  }, 'PUT')
  expect(diagDraftRes.status(), await diagDraftRes.text()).toBe(200)
  const diagDraftVersion = (await diagDraftRes.json()).data.draftVersion as number

  const diagConfirmRes = await apiPost(`/api/his/v1/encounters/${encounterId}/diagnosis/actions/confirm`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detailAfterDoc.encounter.versionId },
    input: { expectedDraftVersion: diagDraftVersion },
  })
  expect(diagConfirmRes.status(), await diagConfirmRes.text()).toBe(200)

  // 保存第 2 版病历修订草稿（未签署）
  const detailForRev = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${caseId}`)).json(),
  )
  const draft2Res = await apiPost(`/api/his/v1/encounters/${encounterId}/clinical-document/draft`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detailForRev.encounter.versionId },
    input: {
      expectedDraftVersion: detailForRev.clinicalDocument?.draft?.version ?? 0,
      document: {
        ...baseDoc,
        assessment: '活动后胸闷待查，待结合心电图及血脂结果进一步明确。',
      },
    },
  }, 'PUT')
  expect(draft2Res.status(), await draft2Res.text()).toBe(200)

  // 开立 12 导联心电图检查申请（在途）
  const examDraftRes = await apiPost(`/api/his/v1/encounters/${encounterId}/examination-request/draft`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detailForRev.encounter.versionId },
    input: {
      expectedDraftVersion: 0,
      indication: '活动后胸闷排查心肌缺血',
      serviceId: 'examination-ecg-12-lead',
    },
  }, 'PUT')
  expect(examDraftRes.status(), await examDraftRes.text()).toBe(200)
  const examDraftVersion = (await examDraftRes.json()).data.draftVersion as number

  const examIssueRes = await apiPost(`/api/his/v1/encounters/${encounterId}/examination-request/actions/issue`, {
    expectedVersions: { [`Encounter/${encounterId}`]: detailForRev.encounter.versionId },
    input: { expectedDraftVersion: examDraftVersion },
  })
  expect(examIssueRes.status(), await examIssueRes.text()).toBe(200)

  // 刷新医生站确保页面展示最新状态
  await page.reload()
  await expect(page.getByRole('region', { name: '当前患者' })).toContainText('林婉清')

  // 3) 再次选择同一病例 -> 弹出“继续上次 / 重新开始”对话框（对照原型 resume 场景）
  await openGoldenCase.click()
  const caseBCard = page.getByRole('region', { name: '黄金案例' }).getByRole('button', { name: /病例二/ })
  await expect(caseBCard).toContainText('进行中')
  await caseBCard.click()

  const resumeDialog = page.getByRole('dialog')
  await expect(resumeDialog).toBeVisible()
  await expect(resumeDialog).toContainText('林婉清 · 间断活动后胸闷两周')
  await expect(resumeDialog).toContainText('进行中')
  await expect(resumeDialog).toContainText('已接诊')
  const shanghaiStart = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit',
  }).format(new Date(runB!.startedAt))
  await expect(resumeDialog).toContainText(shanghaiStart + ' 开始')
  await expect(resumeDialog.getByRole('button', { name: '重新开始', exact: true })).toBeVisible()
  await expect(resumeDialog.getByRole('button', { name: '继续上次', exact: true })).toBeVisible()

  const shotsDir = process.env.CLINMESH_T06_SHOTS_DIR
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true })
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(shotsDir, 'impl-resume-1440x900.png') })
  }

  // 4) 点“重新开始” -> 列出未完成事项并要求确认（对照原型 restart-confirm 场景）
  await resumeDialog.getByRole('button', { name: '重新开始', exact: true }).click()
  await expect(resumeDialog).toContainText('重新开始林婉清')
  await expect(resumeDialog).toContainText('这次体验还有未完成事项')
  await expect(resumeDialog).toContainText('门诊病历第 2 版')
  await expect(resumeDialog).toContainText('未签署')
  await expect(resumeDialog).toContainText('常规十二导联心电图')
  await expect(resumeDialog.getByRole('button', { name: '返回', exact: true })).toBeVisible()
  await expect(resumeDialog.getByRole('button', { name: '结束并重新开始', exact: true })).toBeVisible()

  if (shotsDir) {
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(shotsDir, 'impl-restart-confirm-1440x900.png') })
  }

  // 5) 点“返回”不结束旧体验
  await resumeDialog.getByRole('button', { name: '返回', exact: true }).click()
  await expect(resumeDialog).toHaveCount(0)
  await expect(page.getByRole('region', { name: '当前患者' })).toContainText('林婉清')

  // 6) 再次打开并确认“结束并重新开始” -> 旧体验归档、队列无同名重复患者、进入新体验待接诊
  await openGoldenCase.click()
  await page.getByRole('region', { name: '黄金案例' }).getByRole('button', { name: /病例二/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: '重新开始', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '结束并重新开始', exact: true }).click()

  await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toBeVisible()
  const activeAfter = await (await page.request.get(`${browserApp.origin}/api/sim/v1/synthetic-cases/golden-pack/active`)).json() as Array<{ draftId: string; outpatientCaseId: string }>
  expect(activeAfter).toHaveLength(1)
  expect(activeAfter[0]!.outpatientCaseId).not.toBe(caseId)

  const queueAfter = await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/queue`)).json() as { items: Array<{ patient: { name: string } }> }
  expect(queueAfter.items.filter(item => item.patient.name === '林婉清')).toHaveLength(1)

  // 旧记录归档可查、不删除
  const oldCaseRes = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${caseId}`)
  expect(oldCaseRes.status()).toBe(200)
})
