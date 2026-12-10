// @vitest-environment jsdom
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { InpatientReportedFactVerification } from './reported-fact-verification.tsx'
import { OutpatientClinicalScoresDisclosure } from './clinical-scores-panel.tsx'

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

it('门诊无活动包且没有项目行时仍可采信四来源，保留出处并刷新本病例总账、提示和评分', async () => {
  const sources = ['clinmesh-previsit-intake', 'clinmesh-ambient-scribe', 'clinmesh-followup-reply', 'clinmesh-external-manual-entry']
  const subjects = [
    { subjectKind: 'outpatient', subjectId: 'case-1' },
    { subjectKind: 'patient', subjectId: 'patient-1' },
    { subjectKind: 'care-plan', subjectId: 'plan-1' },
    { subjectKind: 'diagnostic-closure', subjectId: 'closure-1' },
  ] as const
  const verified = new Set<string>()
  const sent: unknown[] = []
  const paths: string[] = []
  let ledgerReads = 0
  let scoreReads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { input: { factId: string; expectedSourceVersion: string } }
      sent.push(body)
      paths.push(path)
      const response = { ...fact, factId: body.input.factId }
      verified.add(body.input.factId)
      return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: { fact: response,
        verification: { verificationId: body.input.factId, subjectKind: 'outpatient', subjectId: 'case-1', patientId: 'patient-1',
          factId: body.input.factId, itemCode: 'smoking-status', sourceReference: 'Previsit/round-1', sourceVersion: '2', decision: 'verified', note: null,
          verifiedAt: at, verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', verifiedByPractitionerRoleId: 'role' } } })
    }
    if (path.endsWith('/clinical-fact-ledger')) {
      ledgerReads++
      return Response.json({ trace: { hospitalId: 'synthetic', evaluatedAsOf: at, mappingVersion: '1' },
      patientId: 'patient-1', subjectKind: 'outpatient', subjectId: 'case-1', includeSuperseded: false,
      facts: sources.map((sourceSystemId, index) => ({ ...fact, factId: `reported-${index}`, category: index === 0 ? 'allergy' : 'bedside-questionnaire',
        itemCode: { code: index === 0 ? 'allergy-synthetic' : 'smoking-status', display: `自报事实${index}`, system: 'urn:synthetic' },
        provenance: { ...fact.provenance, sourceSystemId, reportedFact: { ...subjects[index], sourceItemKey: String(index), registeredByActorId: 'doctor', registeredAt: at } },
        qualityFlags: verified.has(`reported-${index}`) ? [] : ['reported-unverified'],
      })), summary: { totalFacts: 4, eligibleCount: 0, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0, verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0 } })
    }
    scoreReads++
    return Response.json(clinicalScoreBundleSchema.parse({ encounterId: 'enc-1', encounterVersion: '1', evaluatedAt: at, vitalSigns: null,
      riskAssessment: { effectiveStSegmentDeviation: null, observationId: null, observationVersion: null, provenanceId: null, recordedAt: null, recordedBy: null, revision: 0,
        values: { anginaEpisodes24h: null, aspirinUsedLast7Days: null, cardiacArrestOnAdmission: null, killipClass: null, priorBleedingHistory: null, smokingStatus: null, stSegmentDeviation: null } },
      scores: ['ckd-epi-2021-egfr', 'cockcroft-gault-crcl', 'grace-acs', 'timi-ua-nstemi', 'precise-dapt', 'ascvd-ldl-target'].map(id => ({
        id, missingInputs: ['smokingStatus'], sourceReferences: [], status: 'incomplete', summaryEn: 'Missing', summaryZh: '待补', tierCode: null, tierLabelEn: null, tierLabelZh: null, titleEn: id, titleZh: id, unit: '分', value: null,
      })),
    }))
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  client.setQueryData(['disease-pack', 'test', 'outpatient', 'case-1', 'prompts'], {})
  const ui = () => <QueryClientProvider client={client}><OutpatientClinicalScoresDisclosure caseId="case-1" encounterId="enc-1" encounterVersion="1" locale="zh-CN" readOnly={false} scope="test" /></QueryClientProvider>
  const view = render(ui())
  const open = () => {
    const details = screen.getByText('专病风险评估与临床评分').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
  }
  open()
  expect(await screen.findByText(/诊前家属代述/)).toBeTruthy()
  expect(screen.getByText(/听写陈述/)).toBeTruthy()
  expect(screen.getByText(/随访回复/)).toBeTruthy()
  expect(screen.getByText(/外院手工录入/)).toBeTruthy()
  for (let index = 0; index < 4; index++) {
    await userEvent.setup().click(screen.getByRole('button', { name: `采信自报事实${index}` }))
    await waitFor(() => expect(screen.queryByRole('button', { name: `采信自报事实${index}` })).toBeNull())
  }
  expect(sent).toEqual(sources.map((_, index) => ({ input: { factId: `reported-${index}`, expectedSourceVersion: '2', ...(index === 0 ? {} : subjects[index]) } })))
  expect(paths).toEqual([
    '/api/his/v1/outpatient/cases/case-1/clinical-fact-verifications',
    ...Array.from({ length: 3 }, () => '/api/his/v1/patients/patient-1/clinical-fact-verifications'),
  ])
  expect(scoreReads).toBeGreaterThanOrEqual(5)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(client.getQueryState(['disease-pack', 'test', 'outpatient', 'case-1', 'prompts'])?.isInvalidated).toBe(true)
  expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('disease-packs'))).toBe(false)
  const readsBeforeReopen = ledgerReads
  view.unmount()
  render(ui())
  open()
  await waitFor(() => expect(ledgerReads).toBeGreaterThan(readsBeforeReopen))
  await waitFor(() => expect(screen.queryByRole('button', { name: '采信自报事实0' })).toBeNull())
})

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
