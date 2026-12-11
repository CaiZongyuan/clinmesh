import type { Request } from '@playwright/test'
import { signClinicalChangesetResponseSchema, type ChangesetSignGroupOutcome } from '@clinmesh/contracts/clinical-proposal'
import { selectWorkspaceMode } from './inpatient-ui.ts'
import { expect, test, loginPciBrowser } from './inpatient-pci.fixture.ts'
import { runPciBrowserJourney } from './inpatient-pci.journey.ts'
import { preparePciThroughPages, type OpenPciPatient } from './inpatient-pci-preparation.journey.ts'

test('从零页面完成 PCI 九检、台内用药与联动专科护理、未知收款恢复、归档核定与原交易退款', { tag: ['@pci-flow', '@dedicated-e2e'] }, async ({ page, pciApp: app }) => {
  test.setTimeout(180_000)
  const errors: string[] = []
  const writes: string[] = []
  const requestIndices = new Map<Request, number>()
  const signResponses: Promise<{ index: number; group: ChangesetSignGroupOutcome }[]>[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (['POST', 'PUT'].includes(request.method())) { requestIndices.set(request, writes.length); writes.push(new URL(request.url()).pathname) }
  })
  page.on('response', response => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/clinical-changesets/actions/sign')) return
    signResponses.push(response.json().then(body => {
      expect(response.status()).toBe(200)
      const result = signClinicalChangesetResponseSchema.parse(body).data
      expect(result.outcome).toBe('committed')
      const index = requestIndices.get(response.request())
      expect(index).toBeDefined()
      return result.groups.map(group => ({ index: index!, group }))
    }))
  })
  const open: OpenPciPatient = async (role, name) => {
    await loginPciBrowser(page, app, role)
    await page.goto(`${app.origin}/${role === 'cashier' ? 'billing' : role === 'pharmacist' ? 'pharmacy' : 'inpatient'}`)
    if (role === 'cashier') await selectWorkspaceMode(page, '住院')
    if (role === 'pharmacist') await selectWorkspaceMode(page, '住院')
    // 护士一览板床位格与医生三栏列表以患者名定位；其余岗位保留表格"查看"按钮
    if (role === 'ward-nurse' || role === 'inpatient-doctor' || role === 'medical-insurance') await page.getByRole('button', { name: new RegExp(name) }).click()
    else if (role === 'pharmacist') await page.getByRole('button', { name: new RegExp(`^查看${name} ·`) }).first().click()
    else await page.getByRole('button', { name: `查看${name}`, exact: true }).click()
  }
  const stay = await preparePciThroughPages(page, app, open)
  await runPciBrowserJourney(page, app, open, stay)
  const committed = (await Promise.all(signResponses)).flat()
  expect(committed.every(item => item.group.status === 'committed')).toBe(true)
  expect(new Set(committed.map(item => item.group.executionIdempotencyKey)).size).toBe(committed.length)
  const signedIndices = (operation: string) => committed.filter(item => item.group.commandOperation === operation).map(item => item.index)
  const medicationIssues = signedIndices('inpatient.order.issue')
  const indices = (suffix: string) => writes.flatMap((path, index) => path.endsWith(suffix) ? [index] : [])
  expect(indices('/investigations/issue')).toHaveLength(0)
  expect(signedIndices('inpatient.investigation.issue')).toHaveLength(9)
  expect(indices('/investigations/acknowledge')).toHaveLength(9)
  expect(indices('/orders/issue')).toHaveLength(0)
  expect(medicationIssues).toHaveLength(4)
  expect(indices('/executions/dispense')).toHaveLength(4)
  expect(indices('/executions/administer')).toHaveLength(4)
  expect(indices('/surgeries/request')).toHaveLength(2)
  expect(indices('/surgeries/confirm-consent')).toHaveLength(2)
  expect(indices('/surgeries/execute')).toHaveLength(2)
  expect(indices('/investigations/acknowledge').at(-1)!).toBeLessThan(indices('/surgeries/execute')[0]!)
  const angiographyRequest = indices('/surgeries/request')[0]!
  const angiographyConsent = indices('/surgeries/confirm-consent')[0]!
  const angiographyExecution = indices('/surgeries/execute')[0]!
  expect(indices('/executions/administer')[2]!).toBeLessThan(angiographyRequest)
  expect(angiographyRequest).toBeLessThan(angiographyConsent)
  expect(angiographyConsent).toBeLessThan(angiographyExecution)
  for (const suffix of ['/executions/dispense', '/executions/administer']) {
    expect(indices(suffix).filter(index => index > angiographyConsent && index < angiographyExecution)).toEqual([])
  }
  expect(medicationIssues.filter(index => index > angiographyConsent && index < angiographyExecution)).toEqual([])
  expect(indices('/surgeries/execute').at(-1)!).toBeLessThan(medicationIssues.at(-1)!)
  expect(medicationIssues.at(-1)!).toBeLessThan(indices('/executions/dispense').at(-1)!)
  expect(indices('/executions/dispense').at(-1)!).toBeLessThan(indices('/executions/administer').at(-1)!)
  expect(app.modelCalls).toBe(0)
  expect(errors).toEqual([])
})
