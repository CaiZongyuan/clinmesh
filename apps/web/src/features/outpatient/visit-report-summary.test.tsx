// @vitest-environment jsdom
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { VisitReportSummary } from './visit-report-summary.tsx'

const issuedAt = '2026-10-10T10:00:00+08:00'
const detail = doctorCaseDetailSchema.parse({
  registrationNumber: null, allergies: [], caseId: 'case-1', encounter: { id: 'encounter-1', versionId: '1' },
  patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
  presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
  laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [{
    id: 'request-1', catalogItemId: 'service-1', indicationCode: 'clinical-evaluation',
    serviceRequestId: 'service-request-1', serviceRequestVersion: '1', taskId: 'task-1', taskVersion: '1', status: 'reported', version: 1,
    report: { conclusion: '合成结论', diagnosticReportId: 'report-1', diagnosticReportVersion: '1', issuedAt,
      revisionNumber: 1, specimenId: 'specimen-1', status: 'final', results: [{
        code: 'SYN-1', display: '合成指标', interpretation: 'normal', observationId: 'observation-1',
        referenceRange: { low: 0, high: 10, text: '0–10' }, unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' }, value: 5.1,
      }] },
  }] },
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('shows the current value, local source and time without an empty trend and opens its report', async () => {
  const open = vi.fn()
  render(<VisitReportSummary detail={detail} locale="zh-CN" onOpen={open} />)
  expect(screen.queryByText(/趋势|较上次/)).toBeNull()
  expect(screen.getByText(/本院.*签发.*2026/)).toBeTruthy()
  await userEvent.setup().click(screen.getByRole('button', { name: /合成指标.*5.1 mg\/L/ }))
  expect(open).toHaveBeenCalledWith('laboratory', 'request-1', 'report-1')
})

function point(id: string, effectiveAt: string, value: number, unit = 'mg/L'): ClinicalFact {
  return {
    factId: id, category: 'laboratory', itemCode: { code: 'SYN-1', system: 'urn:test', display: '合成指标' },
    method: 'Method A', specimenOrSite: null, orderedAt: null, effectiveAt, reportedAt: effectiveAt,
    provenance: { recordType: 'Observation', recordId: id, recordVersion: '1', sourceSystemId: 'clinmesh-his-fhir' },
    value: { rawText: `${value} ${unit}`, normalizedValue: { value, unit } },
    institutionScope: 'local', recordStatus: 'final', presence: 'present',
    relation: { supersededByFactId: null, supersedesFactId: null }, verificationStatus: 'not-applicable',
    ingestedAt: effectiveAt, mappingVersion: '1', qualityFlags: [], suspiciousReasons: [], conflictingFactIds: [],
    requiresRecheckPrompt: false, validityDays: null, isExpiredAtAsOf: false,
    clinicianVerification: { verified: false, verifiedAt: null, verifiedByActorId: null, verifiedByPractitionerId: null, note: null },
    eligibleForScoringAndRedLine: true, ineligibleReasons: [],
  }
}

const current = point('observation-1', issuedAt, 5.1)
const prior = point('prior', '2026-10-08T10:00:00+08:00', 4.9)
function show(facts: ClinicalFact[]) {
  vi.stubGlobal('fetch', async () => Response.json({
    trace: { hospitalId: 'test', evaluatedAsOf: issuedAt, mappingVersion: '1' },
    patientId: detail.patient.id, subjectId: detail.caseId, subjectKind: 'outpatient', includeSuperseded: false, facts,
    summary: { totalFacts: facts.length, eligibleCount: facts.length, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0,
      verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0 },
  }))
  render(<QueryClientProvider client={new QueryClient()}>
    <VisitReportSummary detail={detail} locale="zh-CN" scope="scope" revision="v1" onOpen={vi.fn()} />
  </QueryClientProvider>)
}

it('pairs the current observation with a trusted earlier measurement and its source', async () => {
  show([current, prior])
  expect(await screen.findByText(/较上次 \+0.2 mg\/L/)).toBeTruthy()
  expect(screen.getByText(/4.9 mg\/L/)).toBeTruthy()
  expect(screen.getByText(/本院检验.*v1/)).toBeTruthy()
  expect(screen.queryByText(/Observation|prior/)).toBeNull()
  expect(screen.queryByText(/趋势/)).toBeNull()
})

it('lists incomparable raw values and reasons without calculating a change', async () => {
  show([current, point('other-unit', prior.effectiveAt!, 49, 'mg/dL'), { ...prior, method: null },
    { ...point('external', prior.effectiveAt!, 3), institutionScope: 'external', verificationStatus: 'provisional' },
    point('same-time', issuedAt, 8)])
  expect(await screen.findByText(/单位不同/)).toBeTruthy()
  expect(screen.getByText(/49 mg\/dL/)).toBeTruthy()
  expect(screen.getByText(/方法不明/)).toBeTruthy()
  expect(screen.getByText(/外院.*待医生核对/)).toBeTruthy()
  expect(screen.getByText(/时间重叠/)).toBeTruthy()
  expect(screen.queryByText(/趋势|较上次/)).toBeNull()
})

it('expands trusted time points in clinical order on demand and omits superseded records', async () => {
  show([prior, current, point('first', '2026-10-01T10:00:00+08:00', 3.1),
    { ...point('old', '2026-09-15T10:00:00+08:00', 9), relation: { supersededByFactId: 'prior', supersedesFactId: null } }])
  const toggle = await screen.findByRole('button', { name: /查看趋势/ })
  expect(screen.queryByText(/3.1 mg\/L/)).toBeNull()
  await userEvent.setup().click(toggle)
  expect(screen.getByRole('list').textContent).toMatch(/3.1 mg\/L.*4.9 mg\/L.*5.1 mg\/L/)
  expect(screen.queryByText(/^9 mg\/L/)).toBeNull()
  await userEvent.setup().click(screen.getByRole('button', { name: /收起趋势/ }))
  expect(screen.queryByRole('list')).toBeNull()
})

it('does not count multiple readings at one earlier instant as distinct time points', async () => {
  show([current, prior, point('duplicate', '2026-10-08T02:00:00Z', 5)])
  expect(await screen.findByText(/^5 mg\/L/)).toBeTruthy()
  expect(screen.queryByText(/趋势|较上次/)).toBeNull()
})

it('lists the accepted outside report separately without exposing record IDs or using it for a delta', async () => {
  const outside: ClinicalFact = {
    ...prior, institutionScope: 'external', verificationStatus: 'provisional', method: null,
    provenance: { recordType: 'ClinicalReportedFact', recordId: 'DocumentReference/long-internal-id',
      recordVersion: '1', sourceSystemId: 'clinmesh-external-manual-entry' },
    value: { ...prior.value, rawText: '合成医院 · 2026-10-08 · 第 1 页 · 合成指标 4.9 mg/L' },
    clinicianVerification: { ...prior.clinicianVerification, verified: true, verifiedAt: issuedAt },
  }
  show([current, outside,
    { ...outside, factId: 'not-accepted', clinicianVerification: prior.clinicianVerification },
    { ...outside, factId: 'replaced', relation: { supersededByFactId: outside.factId, supersedesFactId: null } },
    { ...outside, factId: 'withdrawn', recordStatus: 'entered-in-error' }])
  expect(await screen.findByText(/合成医院.*2026-10-08.*4.9 mg\/L/)).toBeTruthy()
  expect(screen.getByText(/外院.*已采信.*v1/)).toBeTruthy()
  expect(screen.queryByText(/待医生核对|趋势|较上次|long-internal-id|DocumentReference/)).toBeNull()
})
