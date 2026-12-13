import type { Page } from '@playwright/test'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { startDsapBrowserServer, type DsapScenarioCase } from '../../server/tests/fixtures/dsap-browser.ts'
import { adoptCoronarySuggestion } from './clinical-pack.ts'
import { expect, test as base } from './fixtures.ts'

export type DsapBrowserApp = Awaited<ReturnType<typeof startDsapBrowserServer>>

/*
 * 用法：`test('…', async ({ page, dsapApp }) => { const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases … })`
 * 场景 → 病例（均为合成数据，岗位用 `${role}@demo.clinmesh.local` 登录，`openDsapScenario` 已封装）：
 *   epigastricDiabetesRuleOut 孙文华 门诊 doctor        双包（冠心病+2 型糖尿病），首份心电图已出，肌钙蛋白/D-二聚体待开
 *   highRiskNstemi 陈志远 门诊 doctor        刚接诊；套用组套与按时间回看也用它；`cases.highRiskNstemi.caseId` 即 `/doctor/cases/:id`
 *                              按时间回看读提示卡加 `asOf=${dsapApp.scenarios.replayAsOf}`（知识 2026.06.v1，含已退役的旧声明）
 *   chestWallPainLowRisk 林若安 门诊 doctor        低危胸壁痛，主诊断已确认，尚无心电图/肌钙蛋白（CTA 黄牌流程自己开单）
 *   pregnantChestPain 许晴雯 门诊 doctor        孕妇胸痛，冠心病包/糖尿病包均 inapplicable
 *   familialHypercholesterolemia 周明远 门诊 doctor        FH 识别包 active，只有 recognition 提示卡
 *   highRiskNstemiInpatient 陈志远 住院 inpatient-doctor  同一患者收住院（床 bed-general-1），冠心病已确认，首份心电图 ST 压低，床旁缺项
 * 页面入口：门诊 `/consultation` 点“选择病例 <姓名>”；住院 `/inpatient` 点床位列表里的姓名（没有深链）。
 * 接口入口：`readDsapPacksAndPrompts`。需要别的岗位（护士、收费员）自己 `openDsapScenario` 的同类写法登录。
 */

/** 每用例一个独立服务端：DSAP 参考库 + 已准备好的 epigastricDiabetesRuleOut/highRiskNstemi/chestWallPainLowRisk/pregnantChestPain/familialHypercholesterolemia/highRiskNstemiInpatient 病例（见 `app.scenarios`）。 */
export const test = base.extend<{ dsapApp: DsapBrowserApp }>({
  dsapApp: async ({ webRoot }, use) => {
    const app = await startDsapBrowserServer(webRoot)
    try { await use(app) }
    finally { await app.close() }
  },
})
export { expect }

/** 以场景要求的岗位登录并进入工作台；先退出旧会话，便于同一页面换岗。 */
export async function openDsapScenario(page: Page, app: DsapBrowserApp, scenario: DsapScenarioCase, adoptFor: DsapScenarioCase[] = []) {
  const { origin } = app
  await page.request.post(`${origin}/api/auth/sign-out`, { headers: { origin } })
  const signIn = await page.request.post(`${origin}/api/auth/sign-in/email`, {
    data: { email: `${scenario.role}@demo.clinmesh.local`, password: app.password },
    headers: { origin },
  })
  expect(signIn.status()).toBe(200)
  for (const visit of adoptFor) {
    expect(visit.role).toBe(scenario.role)
    const resource = visit.path === '/consultation' ? 'outpatient/cases' : 'inpatient/admissions'
    await adoptCoronarySuggestion(page, origin, `/api/his/v1/${resource}/${visit.caseId}`)
  }
  await page.goto(`${origin}${scenario.path}`)
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

/** 页面上用患者姓名选择病例：门诊点队列“选择病例 <姓名>”，住院点床位列表里的姓名。 */
export async function selectDsapPatient(page: Page, scenario: DsapScenarioCase) {
  const picker = scenario.path === '/consultation'
    ? page.getByRole('button', { name: `选择病例 ${scenario.patientName}`, exact: true })
    : page.getByRole('button', { name: new RegExp(scenario.patientName) }).first()
  await picker.click()
}

/** 专病包运行时与提示卡（登录会话下的真实接口，不走模型）。 */
export async function readDsapPacksAndPrompts(page: Page, app: DsapBrowserApp, scenario: DsapScenarioCase, query = 'timing=encounter-open') {
  const base = scenario.path === '/consultation'
    ? { packs: `/api/his/v1/outpatient/cases/${scenario.caseId}/disease-packs`, prompts: `/api/his/v1/doctor/cases/${scenario.caseId}/clinical-prompts` }
    : { packs: `/api/his/v1/inpatient/admissions/${scenario.caseId}/disease-packs`, prompts: `/api/his/v1/inpatient/admissions/${scenario.caseId}/clinical-prompts` }
  const packs = await page.request.get(`${app.origin}${base.packs}`)
  expect(packs.status(), await packs.text()).toBe(200)
  const prompts = await page.request.get(`${app.origin}${base.prompts}?${query}`)
  expect(prompts.status(), await prompts.text()).toBe(200)
  return {
    packs: diseasePackRuntimeBundleSchema.parse(await packs.json()),
    prompts: clinicalPromptBundleSchema.parse(await prompts.json()),
  }
}
