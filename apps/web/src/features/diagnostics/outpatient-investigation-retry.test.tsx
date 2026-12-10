// @vitest-environment jsdom
import { doctorCaseDetailSchema, laboratoryRequestSchema, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDoctorCase } from '../../shell/api-client.ts'
import { InvestigationOverview } from '../outpatient/investigation-overview.tsx'

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
function server() {
  let detail = doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', versionId: '1', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成检验患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [1, 2, 3].map(index => laboratoryRequestSchema.parse({
      id: `request-${index}`, catalogItemId: `synthetic-lab-${index}`, indicationCode: 'clinical-evaluation',
      referenceConcept: { id: `synthetic-reference-${index}`, code: `SYN-${index}`, display: `合成检验${index}`, system: 'urn:synthetic:lab', version: '1', sourceLocator: 'synthetic:test' },
      previousReports: [], serviceRequestId: `service-request-${index}`, serviceRequestVersion: '1', status: 'generation-failed',
      generationError: { code: index === 3 ? 'INVESTIGATION_UNSUPPORTED' : 'PROVIDER_TEMPORARY_FAILURE', message: '合成失败' },
      taskId: `task-${index}`, taskVersion: '1', version: 1,
    })) } })
  const posts: { id: string; key: string }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/context') return Response.json(session)
    if (path.endsWith('/doctor/cases/case-1')) return Response.json(detail)
    if (path.endsWith('/actions/retry-generation') && init?.method === 'POST') {
      const id = path.split('/').at(-3)!, key = new Headers(init.headers).get('idempotency-key')!
      posts.push({ id, key })
      const previous = detail.laboratoryRequests!.requests.find(item => item.id === id)!
      expect(JSON.parse(String(init.body))).toEqual({ expectedVersions: { [`Task/${previous.taskId}`]: '1' }, input: { expectedRequestVersion: 1 } })
      const request = laboratoryRequestSchema.parse({ ...previous, status: 'in-progress', generationError: undefined, version: 2, taskVersion: '2' })
      detail = doctorCaseDetailSchema.parse({ ...detail, laboratoryRequests: { ...detail.laboratoryRequests, requests: detail.laboratoryRequests!.requests.map(item => item.id === id ? request : item) } })
      return Response.json({ auditId: `audit-${id}`, requestId: `command-${id}`, warnings: [], effects: [
        { kind: 'updated', reference: `Task/${previous.taskId}`, versionId: '2' },
      ], data: { request } })
    }
    if (path.includes('/recommendations/')) return Response.json({ caseId: 'case-1', kind: 'laboratory', encounterId: 'encounter-1', encounterVersion: '1',
      inputFingerprint: 'a'.repeat(64), status: 'ready', generation: 1, missingInformation: [], stale: false, guidelines: [], caseEvidence: [], items: [] })
    throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
  }))
  return { posts, facts: () => detail }
}
function Harness() {
  const detail = useQuery({ queryKey: ['doctor-case', 'case-1'], queryFn: () => getDoctorCase('case-1') })
  if (!detail.data) return null
  return <InvestigationOverview context={{ session, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成检验患者', onChanged: () => detail.refetch() }}
    detail={detail.data} locale="zh-CN" onRead={() => undefined} readOnly={false} />
}
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('检验行内重试逐项核对，每次使用独立幂等键，不支持重试的项目不提供重试', async () => {
  const api = server(), user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /></QueryClientProvider>)
  await screen.findByRole('button', { name: '重试：合成检验1' })
  expect(screen.queryByRole('button', { name: '重试：合成检验3' })).toBeNull()
  for (const index of [1, 2]) {
    await user.click(screen.getByRole('button', { name: `重试：合成检验${index}` }))
    const preview = screen.getByRole('dialog', { name: '重试申请核对' })
    expect(within(preview).getAllByRole('article')).toHaveLength(1)
    await user.click(within(preview).getByRole('button', { name: '确认重试申请' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: `重试：合成检验${index}` })).toBeNull())
  }
  expect(screen.getByRole('region', { name: '重试申请结果' }).textContent).toContain('合成检验2：办理成功')
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
  expect(new Set(api.posts.map(item => item.key)).size).toBe(2)
  expect(api.facts().laboratoryRequests!.requests.map(item => item.status)).toEqual(['in-progress', 'in-progress', 'generation-failed'])
})
