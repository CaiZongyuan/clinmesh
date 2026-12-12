// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentContextTools } from './agent-context-tools.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('开发者工具按需加载会话并打开只读上下文检查器', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    requests.push(path)
    if (path === '/api/agents/sessions') return Response.json({ sessions: [{
      sessionId: 'asess-dev', conversationId: 1, kind: 'clinician-assistant', title: '合成开发会话',
      scope: { workspaceId: 'workspace-demo', epoch: 'epoch-1', roleCode: 'outpatient-doctor', encounterId: null, caseId: null, patientId: null },
      forkedFromSessionId: null, status: 'idle', lastError: null, messageCount: 1,
      createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z',
    }] })
    if (path.endsWith('/context')) return Response.json({ sessionId: 'asess-dev', defaultContextWindow: 128000, modelCalls: [], contextEvents: [], latestCall: null })
    throw new Error(`Unexpected ${path}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><AgentContextTools zh /></QueryClientProvider>)
  expect(requests).toEqual([])
  fireEvent.click(screen.getByText('会话上下文'))
  fireEvent.click(await screen.findByRole('button', { name: '合成开发会话' }))
  expect(await screen.findByTestId('context-inspector-overlay')).toBeTruthy()
  expect(screen.queryByTestId('context-compact-now-btn')).toBeNull()
  expect(requests).toContain('/api/agents/sessions/asess-dev/context')
  client.clear()
})
