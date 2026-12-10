// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { InpatientReportedFactVerification } from './inpatient-reported-fact-verification.tsx'

const at = '2026-08-24T00:00:00.000Z'
const fact = {
  factId: 'reported-1', category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' },
  value: { rawText: '家属说肌酐升高', normalizedValue: null, respondent: 'family' }, method: null, specimenOrSite: null,
  orderedAt: null, effectiveAt: at, reportedAt: at, provenance: { recordType: 'ClinicalReportedFact', recordId: 'Previsit/round-1', recordVersion: '2', sourceSystemId: 'clinmesh-previsit-intake' },
  institutionScope: 'local', recordStatus: 'final', presence: 'present', relation: { supersedesFactId: null, supersededByFactId: null }, verificationStatus: 'provisional', ingestedAt: at, mappingVersion: '1', qualityFlags: ['reported-unverified'], suspiciousReasons: [], conflictingFactIds: [], requiresRecheckPrompt: true, validityDays: null, isExpiredAtAsOf: false,
  clinicianVerification: { verified: false, verifiedAt: null, verifiedByActorId: null, verifiedByPractitionerId: null, note: null }, eligibleForScoringAndRedLine: false, ineligibleReasons: ['reported-unverified'],
}
const clients: QueryClient[] = []
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.unstubAllGlobals() })

it('住院评分面板显示自报出处，采信失败保留确切版本，切换患者不沿用上次状态', async () => {
  const requests: Array<{ path: string; body: unknown }> = []
  let verified = false
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') {
      requests.push({ path, body: JSON.parse(String(init.body)) as unknown })
      verified = true
      return Response.json({ error: { code: 'SYNTHETIC_FAILURE', message: '测试失败保留事实' } }, { status: 409 })
    }
    return Response.json({ trace: { hospitalId: 'synthetic', evaluatedAsOf: at, mappingVersion: '1' },
      patientId: path.includes('adm-2') ? 'patient-2' : 'patient-1', subjectKind: 'inpatient', subjectId: path.includes('adm-2') ? 'adm-2' : 'adm-1', includeSuperseded: false,
      facts: path.includes('adm-2') ? [] : [fact], summary: { totalFacts: 1, eligibleCount: 0, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0, verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0 } })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  const view = render(<QueryClientProvider client={client}><InpatientReportedFactVerification admissionId="adm-1" enabled locale="zh-CN" scope={['test']} /></QueryClientProvider>)
  expect(await screen.findByText(/Previsit\/round-1/)).toBeTruthy()
  await userEvent.setup().click(screen.getByRole('button', { name: '采信血清肌酐' }))
  await waitFor(() => expect(verified).toBe(true))
  expect(requests).toEqual([{ path: '/api/his/v1/inpatient/admissions/adm-1/clinical-fact-verifications', body: { input: { factId: 'reported-1', expectedSourceVersion: '2' } } }])
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.getByRole('button', { name: '采信血清肌酐' })).toBeTruthy()
  view.rerender(<QueryClientProvider client={client}><InpatientReportedFactVerification admissionId="adm-2" enabled locale="zh-CN" scope={['test']} /></QueryClientProvider>)
  await waitFor(() => expect(screen.queryByText(/Previsit\/round-1/)).toBeNull())
})

it('采信成功刷新总账并失效本主体评分和提示，重新挂载保持已采信状态', async () => {
  let verified = false
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const confirmed = { ...fact, qualityFlags: [], ineligibleReasons: [], clinicianVerification: {
      verified: true, verifiedAt: at, verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', note: null,
    } }
    if (init?.method === 'POST') {
      verified = true
      return Response.json({ auditId: 'audit', requestId: 'request', effects: [], warnings: [], data: {
        fact: confirmed, verification: { verificationId: 'verification', subjectKind: 'inpatient', subjectId: 'adm-1', patientId: 'patient-1',
          factId: 'reported-1', itemCode: '2160-0', sourceReference: 'Previsit/round-1', sourceVersion: '2', decision: 'verified', note: null,
          verifiedAt: at, verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', verifiedByPractitionerRoleId: 'role' },
      } })
    }
    return Response.json({ trace: { hospitalId: 'synthetic', evaluatedAsOf: at, mappingVersion: '1' }, patientId: 'patient-1', subjectKind: 'inpatient', subjectId: 'adm-1',
      includeSuperseded: false, facts: [verified ? confirmed : fact], summary: { totalFacts: 1, eligibleCount: 0, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0, verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0 } })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  client.setQueryData(['test', 'adm-1', 'clinical-scores'], {})
  client.setQueryData(['disease-pack', ['test'], 'inpatient', 'adm-1', 'prompts'], {})
  const view = render(<QueryClientProvider client={client}><InpatientReportedFactVerification admissionId="adm-1" enabled locale="zh-CN" scope={['test']} /></QueryClientProvider>)
  await userEvent.setup().click(await screen.findByRole('button', { name: '采信血清肌酐' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '采信血清肌酐' })).toBeNull())
  expect(client.getQueryState(['test', 'adm-1', 'clinical-scores'])?.isInvalidated).toBe(true)
  expect(client.getQueryState(['disease-pack', ['test'], 'inpatient', 'adm-1', 'prompts'])?.isInvalidated).toBe(true)
  view.unmount()
  render(<QueryClientProvider client={client}><InpatientReportedFactVerification admissionId="adm-1" enabled locale="zh-CN" scope={['test']} /></QueryClientProvider>)
  await waitFor(() => expect(screen.queryByRole('button', { name: '采信血清肌酐' })).toBeNull())
})
