import { expect, openDsapScenario, readDsapPacksAndPrompts, selectDsapPatient, test } from './dsap.fixture.ts'

// 只验证夹具：病例可进入、专病包运行时已启用、提示卡接口有卡。新界面由各切片自己的 spec 验证。
test('DSAP 夹具：门诊双包病例与住院病例可进入，专病包已启用且提示卡有卡；按时间回看带知识版本', async ({ page, dsapApp }) => {
  test.setTimeout(120_000)
  const { cases, replayAsOf } = dsapApp.scenarios
  const { epigastricDiabetesRuleOut, highRiskNstemi, highRiskNstemiInpatient } = cases

  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut, [epigastricDiabetesRuleOut])
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  await expect(page.getByRole('region', { name: '当前患者', exact: true }).getByRole('heading', { name: epigastricDiabetesRuleOut.patientName })).toBeVisible()
  const outpatient = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  expect(outpatient.packs.packs.filter(pack => pack.activationStatus === 'active').map(pack => pack.packId)).toEqual(['coronary-cad', 't2dm-renal-care'])
  expect(outpatient.prompts.cards.some(card => card.category === 'rule-out-checklist')).toBe(true)

  const replay = await readDsapPacksAndPrompts(page, dsapApp, highRiskNstemi, `timing=encounter-open&asOf=${replayAsOf}`)
  // Other packs may also have knowledge effective by then; t2dm-renal-care only takes effect on 2026-08-01.
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).toMatchObject({ 'coronary-cad': '2026.06.v1' })
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).not.toHaveProperty('t2dm-renal-care')
  expect(replay.prompts.cards.length).toBeGreaterThan(0)

  await openDsapScenario(page, dsapApp, highRiskNstemiInpatient, [highRiskNstemiInpatient])
  await selectDsapPatient(page, highRiskNstemiInpatient)
  await expect(page.getByText(highRiskNstemiInpatient.patientName).first()).toBeVisible()
  await expect(page.getByText('检验结果读取失败')).toHaveCount(0)
  const investigations = await page.request.get(`${dsapApp.origin}/api/his/v1/inpatient/admissions/${highRiskNstemiInpatient.caseId}/investigations`)
  expect(investigations.status(), await investigations.text()).toBe(200)
  const inpatient = await readDsapPacksAndPrompts(page, dsapApp, highRiskNstemiInpatient)
  expect(inpatient.packs.packs.filter(pack => pack.activationStatus === 'active').map(pack => pack.packId)).toEqual(['coronary-cad'])
  expect(inpatient.prompts.cards.some(card => card.category === 'missing-fact')).toBe(true)
})
