import { test } from './inpatient-drg.fixture.ts'
import { runDrgProgressJourney } from './inpatient-drg-progress.journey.ts'

test('住院正常DRG状态隐藏头部进度，详情保留费用与术中刷新且其他岗位不显示', async ({ page, browserApp }, info) => {
  await runDrgProgressJourney(page, browserApp, info, () => page.goto(browserApp.origin + '/inpatient').then(() => {}))
})
