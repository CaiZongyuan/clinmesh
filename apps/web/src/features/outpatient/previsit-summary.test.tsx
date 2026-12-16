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

it('结构化事实分组展示既往史/个人史/家族史并支持手动收起与展开记忆，不显示工程化合成标签', async () => {
  const client = new QueryClient()
  const at = '2026-08-24T10:00:00Z'
  const sessionId = crypto.randomUUID()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    return Response.json({
      sessions: [{
        roleplayMode: 'simulated-agent',
        sessionId,
        respondent: 'self',
        flags: [],
        chiefComplaint: '劳力性胸闷近三周',
        summary: '主诉 劳力性胸闷近三周',
        rounds: 4,
        unresolved: ['近期用药', '过敏史'],
        facts: [
          { item: 'complaint', label: '主诉', value: '胸骨后发紧', subject: 'patient', presence: 'present', source: { answerId: 'a1', turn: 1, version: 1, quote: '胸骨后发紧' } },
          { item: 'trigger', label: '诱因', value: '快走、上楼', subject: 'patient', presence: 'present', source: { answerId: 'a1', turn: 1, version: 1, quote: '快走、上楼' } },
          { item: 'duration', label: '持续时间', value: '5分钟', subject: 'patient', presence: 'present', source: { answerId: 'a1', turn: 1, version: 1, quote: '5分钟' } },
          { item: 'pastHistory', label: '既往病史', value: '高血压', subject: 'patient', presence: 'present', source: { answerId: 'a2', turn: 2, version: 1, quote: '高血压' } },
          { item: 'smoking', label: '个人史', value: '吸烟', subject: 'patient', presence: 'present', source: { answerId: 'a2', turn: 2, version: 1, quote: '平时抽烟' } },
          { item: 'familyHistory', label: '家族史', value: '兄长54岁放过心脏支架', subject: 'relative', presence: 'present', source: { answerId: 'a3', turn: 3, version: 1, quote: '兄长54岁放过心脏支架' } },
        ],
        sources: [{ answerId: 'a1', turn: 1, version: 1, question: '这次主要哪里不舒服？', item: 'complaint', quote: '胸骨后发紧', at }],
      }],
    })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitSummary caseId="case-structured" patientId="p-1" session={session} scope="scope-1" canWrite zh showDocumentEntry={false} />
    </QueryClientProvider>,
  )

  expect(await screen.findByText('劳力性胸闷近三周')).toBeTruthy()
  expect(screen.getByText('既往病史')).toBeTruthy()
  expect(screen.getByText('高血压')).toBeTruthy()
  expect(screen.getByText('个人史')).toBeTruthy()
  expect(screen.getByText('吸烟')).toBeTruthy()
  expect(screen.getByText('家族史')).toBeTruthy()
  expect(screen.getByText('兄长54岁放过心脏支架')).toBeTruthy()
  expect(screen.queryByText(/AI 患者 · 合成原答/)).toBeNull()
  expect(screen.getByText(/待补问 2 项/)).toBeTruthy()

  // Collapse manually to compact bar: chief complaint & unresolved count stay visible
  fireEvent.click(screen.getByRole('button', { name: '收起' }))
  expect(screen.getByText('劳力性胸闷近三周')).toBeTruthy()
  expect(screen.getByText(/待补问 2 项/)).toBeTruthy()
  expect(screen.queryByText('兄长54岁放过心脏支架')).toBeNull()

  // Expand back
  fireEvent.click(screen.getByRole('button', { name: '展开' }))
  expect(screen.getByText('兄长54岁放过心脏支架')).toBeTruthy()
})
