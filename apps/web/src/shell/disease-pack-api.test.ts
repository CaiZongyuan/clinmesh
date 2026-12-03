import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dismissClinicalPrompt,
  getClinicalPrompts,
  getDiseasePacks,
  issueExaminationRequest,
  issueImagingRequest,
  issueLaboratoryRequest,
  toggleDiseasePack,
  verifyClinicalFact,
} from './api-client.ts'

const outpatient = { caseId: 'case 1', kind: 'outpatient' } as const
const inpatient = { admissionId: 'adm-1', kind: 'inpatient' } as const
const envelope = (data: unknown) => Response.json({ auditId: 'a', data, effects: [], requestId: 'r', warnings: [] })

function stubFetch(body: unknown) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => body instanceof Response ? body : Response.json(body))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
const call = (fetch: ReturnType<typeof stubFetch>) => ({
  body: fetch.mock.calls[0]?.[1]?.body === undefined ? undefined : JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)),
  headers: fetch.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined,
  init: fetch.mock.calls[0]?.[1],
  url: String(fetch.mock.calls[0]?.[0]),
})

afterEach(() => vi.unstubAllGlobals())

describe('disease pack API client', () => {
  it('reads the pack runtime of an outpatient case and an inpatient admission', async () => {
    const runtime = { evaluatedAt: '2026-11-28T10:00:00+08:00', packs: [], subjectId: 's', subjectKind: 'outpatient' }
    let fetch = stubFetch(runtime)
    await getDiseasePacks(outpatient)
    expect(call(fetch).url).toBe('/api/his/v1/outpatient/cases/case%201/disease-packs')
    fetch = stubFetch({ ...runtime, subjectKind: 'inpatient' })
    await getDiseasePacks(inpatient)
    expect(call(fetch).url).toBe('/api/his/v1/inpatient/admissions/adm-1/disease-packs')
  })

  it('rejects a pack runtime that fails the contract', async () => {
    stubFetch({ packs: [] })
    await expect(getDiseasePacks(outpatient)).rejects.toBeDefined()
  })

  it('serialises only provided prompt query fields, booleans as true/false', async () => {
    const bundle = {
      blockedAuditCount: 0, cards: [], evaluatedAt: '2026-11-28T10:00:00+08:00', historicalReplay: null,
      llmInvocationCount: 0, sideBySideGroups: [], subjectId: 's', subjectKind: 'outpatient',
    }
    let fetch = stubFetch(bundle)
    await getClinicalPrompts(outpatient, {})
    expect(call(fetch).url).toBe('/api/his/v1/doctor/cases/case%201/clinical-prompts')
    fetch = stubFetch(bundle)
    await getClinicalPrompts(inpatient, {
      asOf: '2026-11-01T08:00:00+08:00', catalogItemId: 'svc/1', reevaluateWithLatestKnowledge: true, timing: 'order-sign',
    })
    const url = new URL(call(fetch).url, 'http://x')
    expect(url.pathname).toBe('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      asOf: '2026-11-01T08:00:00+08:00', catalogItemId: 'svc/1', reevaluateWithLatestKnowledge: 'true', timing: 'order-sign',
    })
  })

  it('toggles a pack with an idempotency key and the expected version', async () => {
    const fetch = stubFetch({})
    await expect(toggleDiseasePack(outpatient, 'p-1', { expectedVersion: 2, note: '理由', overrideMode: 'disabled' }, 'key-12345678')).rejects.toBeDefined()
    const c = call(fetch)
    expect(c.url).toBe('/api/his/v1/outpatient/cases/case%201/disease-packs/p-1/toggle')
    expect(c.init?.method).toBe('POST')
    expect(c.headers?.['idempotency-key']).toBe('key-12345678')
    expect(c.body).toEqual({ input: { expectedVersion: 2, note: '理由', overrideMode: 'disabled' } })
  })

  it('dismisses a prompt card with reason code and note', async () => {
    const fetch = stubFetch({})
    await expect(dismissClinicalPrompt(inpatient, 'rec:a/b', { note: '临床判断不需要', packId: 'p-1', reasonCode: 'clinical-judgement' }, 'key-12345678')).rejects.toBeDefined()
    const c = call(fetch)
    expect(c.url).toBe('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts/rec%3Aa%2Fb/dismiss')
    expect(c.body).toEqual({ input: { note: '临床判断不需要', packId: 'p-1', reasonCode: 'clinical-judgement' } })
  })

  it('records an external fact verification through the audited operation', async () => {
    const fetch = stubFetch(envelope({}))
    await expect(verifyClinicalFact(outpatient, { decision: 'verified', factId: 'f-1' }, 'key-12345678')).rejects.toBeDefined()
    const c = call(fetch)
    expect(c.url).toBe('/api/his/v1/outpatient/cases/case%201/clinical-fact-verifications')
    expect(c.body).toEqual({ input: { decision: 'verified', factId: 'f-1' } })
  })

  it.each([
    ['laboratory', issueLaboratoryRequest, 'laboratory-request'],
    ['imaging', issueImagingRequest, 'imaging-request'],
    ['examination', issueExaminationRequest, 'examination-request'],
  ] as const)('passes clinicalOverride to %s issue only when given', async (_name, issue, segment) => {
    const base = { encounterId: 'enc-1', encounterVersion: '3', expectedDraftVersion: 1 }
    let fetch = stubFetch({})
    await expect(issue(base, 'key-12345678')).rejects.toBeDefined()
    expect(call(fetch).url).toBe(`/api/his/v1/encounters/enc-1/${segment}/actions/issue`)
    expect(call(fetch).body.input).toEqual({ expectedDraftVersion: 1 })
    fetch = stubFetch({})
    const clinicalOverride = { acknowledgedAlerts: ['indication-missing'], note: '外院核对', reasonCode: 'external-result-verified' } as never
    await expect(issue({ ...base, clinicalOverride }, 'key-12345678')).rejects.toBeDefined()
    expect(call(fetch).body.input).toEqual({ clinicalOverride, expectedDraftVersion: 1 })
  })
})
