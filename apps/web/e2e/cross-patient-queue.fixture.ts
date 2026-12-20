import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { commandResponseSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { authoredCasePackSummarySchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  syntheticCaseInstanceSchema,
  syntheticPatientProfileDetailSchema,
  syntheticPatientProfileListSchema,
} from '@clinmesh/contracts/scenario'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test as base } from './fixtures.ts'
import { drgBrowserApi } from './inpatient-drg.fixture.ts'
import { currentRoleHeader } from './request-role.ts'

export const libraryTest = base

export async function observeQueuePage(page: Page) {
  const media: string[] = [], errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/\/(?:imaging-studies|imaging-assets|pathology-assets)\/|\/(?:blocks|tiles)\//, async route => {
    media.push(new URL(route.request().url()).pathname)
    await route.abort('blockedbyclient')
  })
  return { media, errors, assertClean() { expect(media).toEqual([]); expect(errors).toEqual([]) } }
}

export async function preparePatientLibraryQueue(page: Pick<Page, 'request'>, app: Awaited<ReturnType<typeof startBrowserServer>>) {
  const api = drgBrowserApi(page, app)
  await api.login('admin')
  const session = sessionContextSchema.parse(await (await api.get('/api/auth/context')).json())
  const response = await page.request.post(`${app.origin}/api/sim/v1/synthetic-cases/authored-pack/prepare`, {
    headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, app.origin, session.actor.practitionerRoleId)) },
    data: { input: { expectedEpoch: session.actor.epoch } },
  })
  expect(response.status()).toBe(200)
  const preparedPack = commandResponseSchema(authoredCasePackSummarySchema).parse(await response.json()).data
  expect(preparedPack.readyCount).toBeGreaterThanOrEqual(3)

  const list = syntheticPatientProfileListSchema.parse(await (await api.get('/api/sim/v1/synthetic-patients?page=1&pageSize=20')).json())
  expect(list.total).toBe(preparedPack.totalCount)
  expect(list.items.length).toBeGreaterThanOrEqual(3)
  expect(new Set(list.items.map(item => item.profileId)).size).toBe(list.items.length)
  const details = []
  for (const item of list.items) {
    expect(item.activeVisit).toBe(false)
    const detail = syntheticPatientProfileDetailSchema.parse(await (await api.get(`/api/sim/v1/synthetic-patients/${item.profileId}`)).json())
    expect(detail.case?.status).toBe('brief-ready')
    expect(detail.case?.activeBriefRevision).not.toBeNull()
    const current = syntheticCaseInstanceSchema.parse(await (await api.get(`/api/sim/v1/synthetic-cases/${detail.case!.caseId}`)).json())
    expect(current.status).toBe('brief-ready')
    expect(current.activeBriefRevision).toBe(detail.case!.activeBriefRevision)
    details.push(detail)
  }
  expect(new Set(details.map(detail => detail.source.hash)).size).toBe(list.items.length)
  expect(new Set(details.map(detail => detail.case!.caseId)).size).toBe(list.items.length)
  return { api, ordered: list.items, details }
}
