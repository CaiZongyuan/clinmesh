import { previewClinicalChangesetSignResponseSchema, type ClinicalChangesetSignPreviewResult } from '@clinmesh/contracts/clinical-proposal'
import { CLINICAL_PROPOSAL_PORT } from '../../server/src/modules/clinical-proposal/index.ts'
import { createDrgBrowserPatient, expect, test } from './inpatient-drg.fixture.ts'
import { runInpatientOrderBatchJourney } from './inpatient-order-batch.journey.ts'

for (const width of [1600, 390]) for (const degraded of [false, true]) test(`住院药品与护理统一签批，预演拦截与丢响应刷新恢复不重复生效 ${width}px${degraded ? '（降级预检）' : ''}`, async ({ page, browserApp }) => {
  await page.setViewportSize({ width, height: 1000 })
  const subject = await createDrgBrowserPatient(page, browserApp, '合成多医嘱验收患者')
  const proposal = browserApp.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  const previews: ClinicalChangesetSignPreviewResult[] = []
  let clockMs = 0, incrementMs = 10
  proposal.setTestHooks?.({ nowMs: () => clockMs, onPreviewGroupStart: () => { clockMs += incrementMs } })
  await page.route('**/api/his/v1/clinical-changesets/actions/preview-sign', async route => {
    incrementMs = degraded && previews.length > 0 ? 100 : 10
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    previews.push(previewClinicalChangesetSignResponseSchema.parse(await response.json()))
    await route.fulfill({ response })
  })
  try {
    await runInpatientOrderBatchJourney(page, browserApp, subject)
    expect(previews).toHaveLength(2)
    expect(previews[0]).toMatchObject({ canSign: false, degraded: false })
    expect(previews[0]!.groups.some(group => group.issues.some(issue => issue.severity === 'hard-block'))).toBe(true)
    expect(previews[1]).toMatchObject({ canSign: true, degraded })
    expect(previews[1]!.groups.every(group => group.issues.length === 0)).toBe(true)
  } finally {
    proposal.setTestHooks?.(undefined)
    await page.unrouteAll({ behavior: 'wait' })
  }
})
