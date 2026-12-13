import { randomUUID } from 'node:crypto'
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import { expect, type Page } from '@playwright/test'
import { currentRoleHeader } from './request-role.ts'

export async function adoptCoronarySuggestion(page: Page, origin: string, subjectPath: string) {
  const path = `${origin}${subjectPath}/disease-packs`
  const response = await page.request.get(path)
  expect(response.status()).toBe(200)
  const pack = diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(item => item.packId === 'coronary-cad')!
  expect(pack).toMatchObject({ activationStatus: 'inactive', bindingStatus: 'suggested', manualOverride: null })
  const result = await page.request.post(`${path}/coronary-cad/toggle`, {
    headers: { origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, origin)) },
    data: { input: { expectedVersion: pack.manualOverrideVersion, overrideMode: 'enabled', note: '合成医生确认本次评估' } },
  })
  expect(result.status()).toBe(200)
  expect(diseasePackToggleResponseSchema.parse(await result.json()).data).toMatchObject({
    activationStatus: 'active', bindingStatus: 'adopted', manualOverrideVersion: pack.manualOverrideVersion + 1, version: pack.version,
  })
}
