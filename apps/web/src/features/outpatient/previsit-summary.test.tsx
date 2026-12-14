// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SessionContext } from '@clinmesh/contracts/his'
import { afterEach, expect, it, vi } from 'vitest'
import { PrevisitSummary } from './previsit-summary.tsx'

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('接诊时展示主诉、待补问及上传份数，点击展开资料列表，换人关闭', async () => {
  const client = new QueryClient()
  const view = (caseId: string) => <QueryClientProvider client={client}>
    <PrevisitSummary caseId={caseId} patientId={caseId} session={session} scope={caseId} canWrite zh />
  </QueryClientProvider>
  const at = '2026-08-24T10:00:00Z'
  const documentId = crypto.randomUUID()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [{ documentId, patientId: url.includes('/case-b/') ? 'case-b' : 'case-a', version: 1,
      source: 'patient-upload', mediaType: 'application/pdf', uploadedAt: at, size: 1024, supplements: null, available: true }] })
    return Response.json({ sessions: url.includes('/case-b/') ? [] : [{ sessionId: crypto.randomUUID(), respondent: 'family',
      flags: [], summary: '快走时胸闷；用药史：记不清；过敏史：以上都没有', rounds: 1, unresolved: ['何时开始？'],
      sources: [{ answerId: 'reply', turn: 1, version: 1, question: '哪里不舒服？', item: 'complaint', quote: '快走时胸闷', at }] }] })
  }))
  const panel = render(view('case-a'))
  const button = await screen.findByRole('button', { name: '外院资料' })
  expect(screen.getByText(/用药史：记不清；过敏史：以上都没有/)).toBeTruthy()
  expect(screen.getByText(/家属代填/)).toBeTruthy()
  expect(screen.getByText(/待补问 1 项/)).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  const quote = screen.getByRole('button', { name: '预问诊原话' })
  fireEvent.click(quote)
  expect(screen.getByRole('dialog', { name: '预问诊原话' }).textContent).toContain('哪里不舒服？')
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(button)
  await screen.findByText(/患者上传.*第 1 版/)
  expect((await screen.findByRole('button', { name: '忽略归档' })).hasAttribute('data-agent-confirm')).toBe(true)
  panel.rerender(view('case-b'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText(/快走时胸闷/)).toBeNull()
  expect(await screen.findByRole("button", {name: '外院资料'})).toBeTruthy()
})
