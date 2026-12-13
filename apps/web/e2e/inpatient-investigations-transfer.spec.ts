import { test, expect } from './inpatient-investigation.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { selectInpatientStage } from './inpatient-ui.ts'
import { addSecondaryInpatientWard } from '../../server/tests/fixtures/inpatient-secondary-ward.ts'
import { randomUUID } from 'node:crypto'
import { reviewInpatientChangeset } from './inpatient-changeset.fixture.ts'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { sessionContextSchema } from '@clinmesh/contracts/his'
import { closeQueue, openQueue } from './queue-overlay.fixture.ts'
import { inpatientInvestigationCatalogSchema, inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'

test('住院头部仅摘要两项真实检验，仍提示后续异常并可进入完整结果', async ({ page, browserApp, source }) => {
  test.setTimeout(90_000)
  const login = async (role: string) => expect((await page.request.post(`${browserApp.origin}/api/auth/sign-in/email`, {
    headers: { origin: browserApp.origin }, data: { email: `${role}@demo.clinmesh.local`, password: browserApp.password },
  })).status()).toBe(200)
  const post = async (path: string, input: unknown) => page.request.post(`${browserApp.origin}${path}`, {
    headers: { origin: browserApp.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, browserApp.origin)) }, data: { input },
  })
  await login('registrar')
  const patient = fhirResourceSchema.parse(await (await page.request.get(`${browserApp.origin}/fhir/R5/Patient/${source.patientId}`)).json())
  const context = sessionContextSchema.parse(await (await page.request.get(`${browserApp.origin}/api/auth/context`)).json())
  const admission = inpatientCommandResponseSchema.parse(await (await post('/api/his/v1/inpatient/admissions', {
    expectedEpoch: context.actor.epoch, patientId: patient.id, patientVersion: patient.meta!.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000,
  })).json()).data.admission
  const path = `/api/his/v1/inpatient/admissions/${admission.id}`
  await login('ward-nurse')
  expect((await post(`${path}/receive`, { encounterVersion: admission.versionId, bedId: 'bed-general-1' })).status()).toBe(200)
  await login('inpatient-doctor')
  const catalog = inpatientInvestigationCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/inpatient/investigation-catalog`)).json())
  for (const display of ['合成血红蛋白', '合成血红蛋白', '合成血红蛋白', '合成白细胞计数']) {
    const selected = catalog.items.find(item => item.kind === 'laboratory' && item.display === display)!
    const clinical = inpatientFullClinicalSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/clinical`)).json())
    expect((await post(`${path}/investigations/issue`, { encounterVersion: clinical.encounterVersion, catalogVersion: selected.version,
      selection: { kind: 'laboratory', catalogItemId: selected.id, indicationCode: selected.indicationCodes[0] },
    })).status()).toBe(200)
    let state = inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json())
    const issued = state.laboratoryRequests.find(item => item.status === 'issued')!
    await login('ward-nurse')
    expect((await post(`${path}/investigations/send`, { requestId: issued.id, expectedRequestVersion: issued.version,
      serviceRequestVersion: issued.serviceRequestVersion, taskVersion: issued.taskVersion,
    })).status()).toBe(200)
    await login('inpatient-doctor')
    await expect.poll(async () => {
      await browserApp.runtime.dispatchPending()
      state = inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json())
      return state.laboratoryRequests.find(item => item.id === issued.id)?.status
    }).toBe('reported')
    const reported = state.laboratoryRequests.find(item => item.id === issued.id)!
    expect(reported.report).toBeDefined()
    expect((await post(`${path}/investigations/acknowledge`, { requestId: reported.id, expectedRequestVersion: reported.version,
      serviceRequestVersion: reported.serviceRequestVersion, taskVersion: reported.taskVersion,
      diagnosticReportId: reported.report!.diagnosticReportId, diagnosticReportVersion: reported.report!.diagnosticReportVersion,
    })).status()).toBe(200)
  }
  const state = inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json())
  expect(state.laboratoryRequests.flatMap(request => request.report?.results ?? []).map(result => result.interpretation).sort()).toEqual(['high', 'normal', 'normal', 'normal'])
  await page.setViewportSize({ width: 1101, height: 900 })
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByRole('button', { name: `查看${admission.patientName}`, exact: true }).click()
  const summary = page.getByRole('region', { name: '检查检验结果', exact: true })
  await summary.getByRole('button', { name: '检验 1 项异常 / 共 4 项', exact: true }).click()
  const reports = page.getByRole('tabpanel', { name: '检查检验', exact: true })
  await expect(reports.getByRole('article')).toHaveCount(4)
  await expect(reports).toContainText('11.2')
  await expect(reports).toContainText('135')
  await reports.getByRole('button', { name: '查看全文', exact: true }).last().click()
  await expect(page.getByRole('dialog')).toContainText('完整报告')
  await page.keyboard.press('Escape')
  await page.route(`**${path}/investigations`, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SYNTHETIC_READ_FAILURE', message: '合成检验读取失败' } }) }))
  await openQueue(page)
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await closeQueue(page)
  await expect(summary.getByRole('alert')).toContainText('检验结果读取失败')
  await expect(summary.getByRole('button', { name: /^检验/ })).toHaveCount(0)
})

test('住院检验丢回执恢复、护士送检和转科三方交接通过真实入口',async({page,browserApp,source},info)=>{
  await addSecondaryInpatientWard(browserApp.runtime)
  const login=async(name:string,first=false)=>{
    if(!first){await page.getByRole('button',{name:'用户菜单'}).click();await page.getByRole('menuitem',{name:'退出登录'}).click()}
    await page.getByLabel('账户邮箱').fill(`${name}@demo.clinmesh.local`)
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button',{name:'登录',exact:true}).click()
    await expect(page.getByRole('button',{name:'用户菜单'})).toBeVisible()
  }
  const post=async(path:string,input:unknown)=>page.request.post(`${browserApp.origin}${path}`,{headers:{origin:browserApp.origin,'idempotency-key':randomUUID(),...(await currentRoleHeader(page,browserApp.origin))},data:{input}})
  await page.setViewportSize({width:390,height:900})
  await page.goto(`${browserApp.origin}/registration`)
  await login('registrar',true)
  const patient=fhirResourceSchema.parse(await(await page.request.get(`${browserApp.origin}/fhir/R5/Patient/${source.patientId}`)).json())
  const session=sessionContextSchema.parse(await(await page.request.get(`${browserApp.origin}/api/auth/context`)).json())
  const admission=inpatientCommandResponseSchema.parse(await(await post('/api/his/v1/inpatient/admissions',{expectedEpoch:session.actor.epoch,patientId:patient.id,patientVersion:patient.meta!.versionId,admissionRoute:'direct',wardId:'ward-general',depositFen:100000})).json()).data.admission
  const path=`/api/his/v1/inpatient/admissions/${admission.id}`
  await login('ward-nurse')
  expect((await post(`${path}/receive`,{encounterVersion:admission.versionId,bedId:'bed-general-1'})).status()).toBe(200)
  await login('inpatient-doctor')
  await openQueue(page)
  await page.getByRole('button',{name:new RegExp(admission.patientName)}).click()
  await selectInpatientStage(page, "检查检验")
  await page.getByRole('button', { name: '开立住院检查', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '开立住院检查', exact: true })
  await composer.getByRole('button',{name:/^选择合成白细胞计数/}).click()
  const signPath = '/api/his/v1/clinical-changesets/actions/sign'
  const posts: (string | undefined)[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === signPath) posts.push(request.headers()['idempotency-key'])
  })
  const receipts: { key: string | null; status: number }[] = []
  page.on('response', response => {
    const url = new URL(response.url())
    if (url.pathname === '/api/his/v1/command-receipts' && url.searchParams.get('operationId') === 'clinical-changeset.sign') {
      receipts.push({ key: url.searchParams.get('idempotencyKey'), status: response.status() })
    }
  })
  let submitted!: (status: number) => void
  const committed = new Promise<number>(resolve => { submitted = resolve })
  await page.route(`**${signPath}`, async route => {
    const response = await route.fetch()
    submitted(response.status())
    await route.abort('failed')
  }, { times: 1 })
  let initialReceiptAborted = false
  let initialLookupBlocked!: () => void
  const firstLookupFailed = new Promise<void>(resolve => { initialLookupBlocked = resolve })
  await page.route('**/api/his/v1/command-receipts?*', async route => {
    const url = new URL(route.request().url())
    if (!initialReceiptAborted && url.searchParams.get('operationId') === 'clinical-changeset.sign') {
      initialReceiptAborted = true
      initialLookupBlocked()
      await route.abort('failed')
      return
    }
    await route.fallback()
  })
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect(composer).toHaveCount(0)
  const { confirm, summary, bar } = await reviewInpatientChangeset(page, 1)
  await expect(confirm).toBeEnabled()
  await confirm.click()
  expect(await committed).toBe(200)
  await firstLookupFailed
  await expect(page.getByRole('button', { name: '重查签批回执', exact: true })).toBeVisible()
  await page.unrouteAll({ behavior: 'wait' })
  const [signKey] = posts
  expect(signKey).toBeTruthy()
  expect(receipts).toEqual([])
  await page.reload()
  await openQueue(page)
  const recovered = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === '/api/his/v1/command-receipts' && url.searchParams.get('operationId') === 'clinical-changeset.sign'
  })
  await page.getByRole('button',{name:new RegExp(admission.patientName)}).click()
  await selectInpatientStage(page, "检查检验")
  await expect(page.getByRole('region',{name:'住院检查检验',exact:true})).toContainText('待执行')
  expect(commandReceiptLookupSchema.parse(await (await recovered).json())).toMatchObject({ operationId: 'clinical-changeset.sign', idempotencyKey: signKey, status: 'completed' })
  await expect(page.getByRole('button', { name: '重查签批回执' })).toHaveCount(0)
  await expect(summary).toHaveCount(0)
  await expect(bar.getByRole('button', { name: '签批中…', exact: true })).toHaveCount(0)
  expect(posts).toEqual([signKey])
  expect(receipts).toEqual([{ key: signKey, status: 200 }])
  await login('ward-nurse')
  await openQueue(page)
  await page.getByRole('button',{name:new RegExp(admission.patientName)}).click()
  await selectInpatientStage(page, "检查检验")
  await page.setViewportSize({ width: 1600, height: 900 })
  const investigationRow = page.locator('article').filter({ hasText: '合成白细胞计数' })
  const choice = investigationRow.getByRole('checkbox', { name: /^选择采血管：EDTA-K2 紫头管/ })
  await expect(choice).toBeVisible()
  await expect(investigationRow).toContainText('EDTA-K2 紫头管')
  await expect(investigationRow).toContainText('全血')
  await expect(investigationRow.getByRole('button', { name: '校对并送检', exact: true })).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 900 })
  await choice.check()
  await page.getByRole('button', { name: '集中送检', exact: true }).click()
  const dispatchDialog = page.getByRole('dialog', { name: '集中送检核对', exact: true })
  await expect(dispatchDialog.getByRole('article')).toHaveCount(1)
  await expect(dispatchDialog).toContainText('EDTA-K2 紫头管')
  await expect(dispatchDialog).toContainText('全血')
  const sendResponse=page.waitForResponse(response=>response.url().endsWith(`${path}/investigations/send`))
  await dispatchDialog.getByRole('button',{name:'确认送检',exact:true}).click()
  expect((await sendResponse).status()).toBe(200)
  await browserApp.runtime.dispatchPending()
  await openQueue(page)
  await page.getByRole('button',{name:'刷新',exact:true}).click()
  await closeQueue(page)
  await selectInpatientStage(page, "检查检验")
  await expect(page.getByRole('region',{name:'住院检查检验',exact:true})).toContainText('11.2')
  await login('inpatient-doctor')
  await openQueue(page)
  await page.getByRole('button',{name:new RegExp(admission.patientName)}).click()
  await selectInpatientStage(page, "检查检验")
  const reported = inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json()).laboratoryRequests.find(item => item.report)!
  const reportRow = page.locator('article').filter({ hasText: '合成白细胞计数' })
  await expect(reportRow.getByRole('table')).toContainText('11.2')
  await expect(reportRow.getByRole('table')).toContainText(reported.report!.results[0]!.referenceRange.text.replace(/（.*?）/g, '').trim())
  await expect(reportRow.getByRole('columnheader', { name: '参考范围', exact: true })).toBeVisible()
  await expect(reportRow.getByRole('cell', { name: '偏高 ↑', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '连续阅读住院报告', exact: true })).toHaveCount(0)
  await reportRow.getByRole('button', { name: '已阅', exact: true }).click()
  await expect(reportRow).toContainText('报告已阅')
  await expect(reportRow.getByRole('table')).toHaveCount(0)
  await reportRow.getByRole('button', { name: '查看全文', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('cell', { name: '偏高 ↑', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tabpanel', { name: '检查检验', exact: true }).locator('.clinmesh-inpatient-turn > p')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '开立住院检查', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '当前操作', exact: true })).not.toContainText('送检和出报告由其他岗位完成')
  await expect(page.getByRole('region', { name: '当前操作', exact: true })).not.toContainText('等医技科室出报告')
  if (process.env.CLINMESH_CAPTURE_INPATIENT_PAGES === '1') {
    await page.setViewportSize({ width: 1600, height: 1000 })
    await page.locator('.clinmesh-card-workspace').evaluate(element => { element.style.width = '1101px' })
    const capture = info.outputPath('investigation-真实检验已阅与全文-1101-light.png')
    await page.locator('.clinmesh-card-workspace').screenshot({ path: capture, animations: 'disabled' })
    await info.attach('真实合成报告摘要、已阅与全文', { path: capture, contentType: 'image/png' })
  }
  await selectInpatientStage(page, "转科交接")
  await page.getByLabel('转入病区',{exact:true}).click()
  await page.getByRole('option',{name:'外科病区',exact:true}).click()
  await page.getByLabel('转科理由',{exact:true}).fill('合成病区转科评估')
  await page.getByRole('button',{name:'申请转科',exact:true}).click()
  await expect(page.getByRole('region',{name:'住院转科',exact:true})).toContainText('待原科交接')
  await login('ward-nurse')
  await openQueue(page)
  await page.getByRole('button',{name:new RegExp(admission.patientName)}).click()
  await selectInpatientStage(page, "转科交接")
  await page.getByRole('button',{name:'完成原科交接',exact:true}).click()
  await expect(page.getByRole('region',{name:'住院转科',exact:true})).toContainText('待目标科接收')
  expect((await page.request.post(`${browserApp.origin}/api/auth/role`,{headers:{origin:browserApp.origin,...(await currentRoleHeader(page,browserApp.origin))},data:{practitionerRoleId:'practitioner-role-ward-nurse-surgery'}})).status()).toBe(200)
  await page.evaluate(() => { window.name = '' })
  await page.reload()
  const incoming=page.getByRole('region',{name:'待接收转科',exact:true})
  await expect(incoming).toContainText(admission.patientName)
  await incoming.getByLabel('转科接收床位',{exact:true}).click()
  await page.getByRole('option',{name:'1床',exact:true}).click()
  await incoming.getByRole('button',{name:'接收转科并分床',exact:true}).click()
  await openQueue(page)
  await expect(page.getByRole('button',{name:new RegExp(admission.patientName)})).toBeVisible()
  expect(posts).toEqual([signKey])
  expect(receipts).toEqual([{ key: signKey, status: 200 }])
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
})
