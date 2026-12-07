// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useChatHandoffStore } from './chat-handoff.ts'
import { ResearchSpace, type ResearchSpaceSection } from './research-space.tsx'

function buildSession(roleCode: SessionContext['actor']['roleCode']): SessionContext {
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-1',
      practitionerRoleId: `pr-${roleCode}`,
      roleCode,
      scenarioRunId: 'run-1',
      workspaceId: 'ws-demo',
    },
    availableRoles: [],
    user: {
      email: `${roleCode}@demo.clinmesh.local`,
      id: `user-${roleCode}`,
      name: '合成用户',
    },
  }
}

function renderResearchSpace(
  roleCode: SessionContext['actor']['roleCode'],
  onNavigate = vi.fn(),
  initialSection: ResearchSpaceSection = 'cohort',
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ResearchSpace
        initialSection={initialSection}
        locale="zh-CN"
        onNavigate={onNavigate}
        session={buildSession(roleCode)}
      />
    </QueryClientProvider>,
  )
  return { ...view, onNavigate, queryClient }
}

describe('ResearchSpace role visibility, empty analysis guard, and search debounce', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    useChatHandoffStore.getState().consumeHandoff()
  })

  it('explains role restriction for inpatient roles, skips patient queries, and disables 0-patient analysis', async () => {
    const requestedUrls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      requestedUrls.push(url)
      if (url.includes('/api/sim/v1/scenario-runs/current')) {
        return new Response(JSON.stringify({
          epoch: 'epoch-1',
          scenarioId: 'cardiology-demo',
          scenarioRunId: 'run-1',
          status: 'active',
          virtualTime: '2026-12-01T08:00:00Z',
          workspaceId: 'ws-demo',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ items: [], page: 1, pageSize: 20, total: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    for (const roleCode of ['inpatient-doctor', 'ward-nurse'] as const) {
      const { onNavigate, queryClient, unmount } = renderResearchSpace(roleCode)
      try {
        const notice = screen.getByTestId('research-role-unsupported-alert')
        expect(notice.textContent).toContain(roleCode === 'inpatient-doctor' ? '住院医生' : '病区护士')
        expect(notice.textContent).toContain('未发起患者查询')

        const analyzeBtn = screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement
        expect(analyzeBtn.disabled).toBe(true)
        fireEvent.click(analyzeBtn)
        expect(onNavigate).not.toHaveBeenCalled()
        expect(useChatHandoffStore.getState().pendingDraft).toBeNull()

        const searchInput = screen.getByLabelText('筛选合成患者队列') as HTMLInputElement
        expect(searchInput.disabled).toBe(true)
        expect(requestedUrls.some(url => url.includes('/api/his/v1/patients'))).toBe(false)
      } finally {
        unmount()
        queryClient.clear()
      }
    }
  })

  it('debounces patient search keystrokes and enables chat analysis only when cohort has rows', async () => {
    vi.useFakeTimers()
    const patientSearchQueries: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/sim/v1/scenario-runs/current')) {
        return new Response(JSON.stringify({
          epoch: 'epoch-1',
          scenarioId: 'cardiology-demo',
          scenarioRunId: 'run-1',
          status: 'active',
          virtualTime: '2026-12-01T08:00:00Z',
          workspaceId: 'ws-demo',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/his/v1/patients')) {
        const parsed = new URL(url, 'http://localhost')
        const q = parsed.searchParams.get('query') ?? ''
        patientSearchQueries.push(q)
        const items = q === '张三丰'
          ? [{
              id: 'pat-1',
              identifier: 'MRN-001',
              name: '合成张三丰',
              gender: 'male',
              birthDate: '1970-05-12',
              synthetic: true as const,
              versionId: '1',
            }]
          : []
        return new Response(JSON.stringify({ items, page: 1, pageSize: 20, total: items.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const { onNavigate, queryClient, unmount } = renderResearchSpace('outpatient-doctor')
    try {
      // Initial mount triggers one empty-query load; 0 rows keeps analyze disabled
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(patientSearchQueries).toEqual([''])
      expect((screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement).disabled).toBe(true)

      // Rapid keystrokes must NOT fire per-character network requests
      const searchInput = screen.getByLabelText('筛选合成患者队列')
      fireEvent.change(searchInput, { target: { value: '张' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80)
      })
      fireEvent.change(searchInput, { target: { value: '张三' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80)
      })
      fireEvent.change(searchInput, { target: { value: '张三丰' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120)
      })
      expect(patientSearchQueries).toEqual([''])

      // After 250ms debounce settles, exactly one search request fires and updates table
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20)
      })
      expect(patientSearchQueries).toEqual(['', '张三丰'])
      expect(screen.queryByTestId('research-query-error-alert')).toBeNull()

      vi.useRealTimers()
      await waitFor(() => {
        expect((screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement).disabled).toBe(false)
        expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(false)
      })

      // Typing a different search immediately disables cohort actions during the 250ms debounce window
      vi.useFakeTimers()
      fireEvent.change(searchInput, { target: { value: '李四' } })
      expect((screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(screen.getByTestId('research-analyze-in-chat-btn'))
      expect(onNavigate).not.toHaveBeenCalled()

      // Restore previous query and verify actions re-enable cleanly after debounce settles
      fireEvent.change(searchInput, { target: { value: '张三丰' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(280)
      })
      vi.useRealTimers()
      await waitFor(() => {
        expect((screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement).disabled).toBe(false)
      })

      fireEvent.click(screen.getByTestId('research-analyze-in-chat-btn'))
      expect(onNavigate).toHaveBeenCalledWith('/chat')
      expect(useChatHandoffStore.getState().pendingDraft).toContain('共 1 例')
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it('defaults to Literature & Guidelines intelligence view without firing patient cohort queries until switched', async () => {
    const requestedUrls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      requestedUrls.push(url)
      if (url.includes('/api/research/v1/sources/config')) {
        return new Response(JSON.stringify({
          pubmed: { enabled: true, hasApiKey: false },
          europePmc: { enabled: true, preferFullTextXml: true },
          openalex: { enabled: true },
          clinicalTrials: { enabled: true },
          preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
          zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
          firecrawl: { enabled: false, allowedDomains: [], hasApiKey: false },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/research/v1/topics')) {
        return new Response(JSON.stringify({ topics: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/research/v1/papers')) {
        return new Response(JSON.stringify({ papers: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/research/v1/evidence')) {
        return new Response(JSON.stringify({ evidence: [], clinicalFirewallNotice: 'exploratory-research-only' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/research/v1/wiki')) {
        return new Response(JSON.stringify({ pages: [], clinicalFirewallNotice: 'exploratory-research-only' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const { queryClient, unmount } = renderResearchSpace('outpatient-doctor', vi.fn(), 'intelligence')
    try {
      await waitFor(() => {
        expect(screen.getByTestId('research-intelligence-workspace')).toBeTruthy()
      })
      expect(requestedUrls.some(url => url.includes('/api/his/v1/patients'))).toBe(false)
      expect(requestedUrls.some(url => url.includes('/api/research/v1/radar/feed') || url.includes('/api/research/v1/papers'))).toBe(true)
    } finally {
      unmount()
      queryClient.clear()
    }
  })
})
