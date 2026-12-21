// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type DeploymentPolicyKey,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useChatHandoffStore } from '../../shell/spaces/chat-handoff.ts'
import {
  ClinicalResearchExportPolicyError,
  assertClinicalResearchCsvExportAllowed,
} from './clinical-research-egress.ts'
import { ResearchSpace } from './research-space.tsx'

function buildCapabilityMatrix(
  overrides: Partial<Record<DeploymentPolicyKey, boolean>> = {},
): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    })),
    plugins: [
      { moduleId: 'drg-cn', enabled: true },
      { moduleId: 'remote-distribution', enabled: false },
      { moduleId: 'voice', enabled: true },
      { moduleId: 'fhir-interop', enabled: true },
      { moduleId: 'collaboration-canvas', enabled: false },
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: true },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: overrides[item] ?? true,
    })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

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
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ResearchSpace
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
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({
          mode: 'virtual',
          now: '2026-12-01T08:00:00Z',
          revision: 1,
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
        expect(requestedUrls.some(url => url.includes('/api/sim/v1/'))).toBe(false)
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
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(buildCapabilityMatrix())
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({
          mode: 'virtual',
          now: '2026-12-01T08:00:00Z',
          revision: 1,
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

  it('guards clinical-research CSV export via local-file-export deployment policy (disabled vs role-allowlisted)', async () => {
    const blockedMatrix = buildCapabilityMatrix({ 'local-file-export': false })
    const allowedMatrix = buildCapabilityMatrix({ 'local-file-export': true })

    // 1. Direct egress helper throws deterministic error when closed or matrix is unavailable, and succeeds when allowed
    expect(() => assertClinicalResearchCsvExportAllowed({
      roleCode: 'cashier',
      capabilities: undefined,
    })).toThrowError(ClinicalResearchExportPolicyError)
    expect(() => assertClinicalResearchCsvExportAllowed({
      roleCode: 'cashier',
      capabilities: blockedMatrix,
    })).toThrowError(ClinicalResearchExportPolicyError)
    try {
      assertClinicalResearchCsvExportAllowed({
        roleCode: 'cashier',
        capabilities: blockedMatrix,
      })
    } catch (error) {
      expect(error).toBeInstanceOf(ClinicalResearchExportPolicyError)
      expect((error as ClinicalResearchExportPolicyError).code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect((error as ClinicalResearchExportPolicyError).policyKey).toBe('local-file-export')
      expect((error as Error).message).toContain('已被部署策略关闭')
    }

    expect(() => assertClinicalResearchCsvExportAllowed({
      roleCode: 'outpatient-doctor',
      capabilities: allowedMatrix,
    })).not.toThrow()

    // 2. UI disables CSV export button and shows "已被部署策略关闭" when capability matrix disallows local-file-export
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-csv')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    let currentMatrix = blockedMatrix

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(currentMatrix)
      }
      if (url.includes('/api/data/v1/lakehouse/research/export.csv')) {
        return new Response('\uFEFFPatientID,Identifier,Name,Gender,BirthDate,Age\npat-1,MRN-001,张三丰,male,1970-05-12,56', {
          status: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
        })
      }
      if (url.includes('/api/sim/v1/scenario-runs/current')) {
        return Response.json({
          epoch: 'epoch-1',
          scenarioId: 'cardiology-demo',
          scenarioRunId: 'run-1',
          status: 'active',
          virtualTime: '2026-12-01T08:00:00Z',
          workspaceId: 'ws-demo',
        })
      }
      if (url.includes('/api/his/v1/patients')) {
        return Response.json({
          items: [{
            id: 'pat-1',
            identifier: 'MRN-001',
            name: '合成张三丰',
            gender: 'male',
            birthDate: '1970-05-12',
            synthetic: true as const,
            versionId: '1',
          }],
          page: 1,
          pageSize: 20,
          total: 1,
        })
      }
      return Response.json({}, { status: 404 })
    })

    const blockedView = renderResearchSpace('cashier')
    try {
      const alert = await screen.findByTestId('research-export-policy-disabled-alert')
      expect(alert.textContent).toContain('已被部署策略关闭')

      await waitFor(() => {
        expect((screen.getByTestId('research-analyze-in-chat-btn') as HTMLButtonElement).disabled).toBe(false)
      })
      const exportBtn = screen.getByTestId('research-export-csv-btn') as HTMLButtonElement
      expect(exportBtn.disabled).toBe(true)
      expect(exportBtn.title).toContain('已被部署策略关闭')
      fireEvent.click(exportBtn)
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
    } finally {
      blockedView.unmount()
      blockedView.queryClient.clear()
    }

    // 3. When role is allowed in capability matrix (e.g., outpatient-doctor in localFileExportAllowedRoles), CSV export succeeds
    currentMatrix = allowedMatrix
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const allowedView = renderResearchSpace('outpatient-doctor')
    try {
      await waitFor(() => {
        expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(false)
      })
      expect(screen.queryByTestId('research-export-policy-disabled-alert')).toBeNull()
      fireEvent.click(screen.getByTestId('research-export-csv-btn'))
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      })
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-csv')
    } finally {
      allowedView.unmount()
      allowedView.queryClient.clear()
    }
  })

  it('enforces server-side local-file-export revocation even when the browser tab holds a stale allowed capability cache', async () => {
    const allowedMatrix = buildCapabilityMatrix({ 'local-file-export': true })
    const blockedMatrix = buildCapabilityMatrix({ 'local-file-export': false })
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-csv')
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    let policyRevoked = false
    let exportCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(policyRevoked ? blockedMatrix : allowedMatrix)
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return Response.json({
          mode: 'virtual',
          now: '2026-12-01T08:00:00Z',
          revision: 1,
        })
      }
      if (url.includes('/api/his/v1/patients')) {
        return Response.json({
          items: [{
            id: 'pat-1',
            identifier: 'MRN-001',
            name: '合成张三丰',
            gender: 'male',
            birthDate: '1970-05-12',
            synthetic: true as const,
            versionId: '1',
          }],
          page: 1,
          pageSize: 20,
          total: 1,
        })
      }
      if (url.includes('/api/data/v1/lakehouse/research/export.csv')) {
        exportCalls += 1
        return Response.json({
          error: {
            code: DEPLOYMENT_POLICY_ERROR_CODE,
            message: '导出到本机文件已被管理员实时撤销，禁止导出临床科研 CSV。',
            details: { policyKey: 'local-file-export' },
          },
        }, { status: 403 })
      }
      return Response.json({}, { status: 404 })
    })

    const view = renderResearchSpace('outpatient-doctor')
    try {
      // Tab opens while policy is allowed; cached capability matrix shows Export CSV enabled
      await waitFor(() => {
        expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(false)
      })
      expect(screen.queryByTestId('research-export-policy-disabled-alert')).toBeNull()

      // Admin revokes local-file-export in another session while this tab still holds the cached allowed snapshot
      policyRevoked = true
      fireEvent.click(screen.getByTestId('research-export-csv-btn'))

      const alert = await screen.findByTestId('research-export-policy-disabled-alert')
      expect(exportCalls).toBe(1)
      expect(alert.textContent).toContain('导出到本机文件已被管理员实时撤销')
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
      expect(clickSpy).not.toHaveBeenCalled()

      // Capability cache invalidation also flips the export button to disabled
      await waitFor(() => {
        expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(true)
      })
    } finally {
      view.unmount()
      view.queryClient.clear()
    }
  })

  it('defers version-skew reload until CSV export POST completes and reports its build header', async () => {
    const allowedMatrix = buildCapabilityMatrix({ 'local-file-export': true })
    const reload = vi.fn()
    const origLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: origLocation.origin, pathname: '/research', search: '', reload },
    })
    const entry = document.createElement('script')
    entry.type = 'module'
    entry.src = '/assets/main-OldVer01.js'
    document.head.append(entry)
    sessionStorage.clear()
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-csv')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)

    let resolveExport!: (response: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/assembly/v1/capabilities')) return Response.json(allowedMatrix)
      if (url.includes('/api/his/v1/workspace/clock')) {
        return Response.json({ mode: 'virtual', now: '2026-12-01T08:00:00Z', revision: 1 })
      }
      if (url.includes('/api/his/v1/patients')) {
        return Response.json({
          items: [{
            id: 'pat-1', identifier: 'MRN-001', name: '合成导出测试',
            gender: 'male', birthDate: '1970-05-12', synthetic: true as const, versionId: '1',
          }],
          page: 1, pageSize: 20, total: 1,
        })
      }
      if (url.includes('/api/data/v1/lakehouse/research/export.csv')) {
        return new Promise<Response>(resolve => { resolveExport = resolve })
      }
      return Response.json({}, { status: 404 })
    })

    const view = renderResearchSpace('outpatient-doctor')
    try {
      await waitFor(() => {
        expect((screen.getByTestId('research-export-csv-btn') as HTMLButtonElement).disabled).toBe(false)
      })
      fireEvent.click(screen.getByTestId('research-export-csv-btn'))
      await waitFor(() => { expect(resolveExport).toBeDefined() })

      const { observeServerBuildVersion } = await import('../../shell/web-version-sync.ts')
      observeServerBuildVersion('NewVer01')
      expect(reload).not.toHaveBeenCalled()

      resolveExport(new Response('id,name\n1,test\n', {
        status: 200,
        headers: { 'content-type': 'text/csv', 'X-ClinMesh-Web-Build': 'NewVer01' },
      }))
      await waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(1)
      })
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
    } finally {
      entry.remove()
      sessionStorage.clear()
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation })
      view.unmount()
      view.queryClient.clear()
    }
  })
})
