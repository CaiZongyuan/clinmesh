// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runSignOutCleanups } from '../../shell/sign-out-cleanup.ts'
import { DoctorWorkspace } from './doctor-case-controller.tsx'

const RELOAD_SELECTION_KEY = 'clinmesh.doctor-case-reload:v1'

const session: SessionContext = {
  actor: {
    actorId: 'actor-doc-1',
    epoch: 'epoch-1',
    locationId: 'clinic-1',
    organizationId: 'org-1',
    practitionerId: 'prac-1',
    practitionerRoleId: 'role-doc-1',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-1',
    workspaceId: 'ws-1',
  },
  availableRoles: [],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-doc-1',
    name: '合成医生',
  },
}

function scopeKeyFor(target: SessionContext): string {
  return JSON.stringify([
    target.user.id,
    target.actor.workspaceId,
    target.actor.epoch,
    target.actor.actorId,
    target.actor.practitionerRoleId,
  ])
}

function buildQueueItem(caseId: string, name: string) {
  return {
    allergies: [],
    caseId,
    encounterId: `enc-${caseId}`,
    encounterVersion: '1',
    patient: { id: `pat-${caseId}`, identifier: `SYN-${caseId}`, name, synthetic: true as const, versionId: '1' },
    presentation: null,
    priorFacts: [],
    registrationNumber: null,
    status: 'first-visit' as const,
    taskId: `task-${caseId}`,
    taskVersion: '1',
  }
}

function buildDetail(caseId: string, name: string) {
  return {
    allergies: [],
    caseId,
    encounter: { id: `enc-${caseId}`, status: 'in-progress' as const, versionId: '1' },
    patient: { id: `pat-${caseId}`, identifier: `SYN-${caseId}`, name, synthetic: true as const, versionId: '1' },
    presentation: null,
    priorFacts: [],
    registrationNumber: null,
    status: 'first-visit' as const,
    taskId: `task-${caseId}`,
    taskVersion: '1',
  }
}

function buildCompletedItem(caseId: string, name: string) {
  return {
    caseId,
    completedAt: '2026-12-21T08:00:00Z',
    encounterId: `enc-${caseId}`,
    encounterVersion: '2',
    patient: { id: `pat-${caseId}`, identifier: `SYN-${caseId}`, name, synthetic: true as const, versionId: '1' },
  }
}

function buildCompletedDetail(caseId: string, name: string) {
  return {
    caseId,
    clinicalDocuments: [],
    completedAt: '2026-12-21T08:00:00Z',
    encounter: { id: `enc-${caseId}`, status: 'completed' as const, versionId: '2' },
    laboratoryRequests: [],
    patient: { id: `pat-${caseId}`, identifier: `SYN-${caseId}`, name, synthetic: true as const, versionId: '1' },
    timeline: [],
  }
}

describe('DoctorWorkspace reload selection restoration', () => {
  const clients: QueryClient[] = []

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    sessionStorage.clear()
    window.history.replaceState(null, '', '/consultation')
  })

  afterEach(() => {
    cleanup()
    clients.splice(0).forEach(client => client.clear())
    sessionStorage.clear()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  function renderWorkspace() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    return render(
      <QueryClientProvider client={client}>
        <DoctorWorkspace locale="zh-CN" session={session} />
      </QueryClientProvider>,
    )
  }

  function stubApi(options: { completedItems?: ReturnType<typeof buildCompletedItem>[] } = {}) {
    const completedItems = options.completedItems ?? [buildCompletedItem('done-1', '已完诊甲'), buildCompletedItem('done-2', '已完诊乙')]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        const view = url.searchParams.get('view')
        const items = view === 'waiting'
          ? [buildQueueItem('wait-1', '候诊甲'), buildQueueItem('wait-2', '候诊乙')]
          : [buildQueueItem('act-1', '在诊甲'), buildQueueItem('act-2', '在诊乙')]
        return Response.json({ items, page: 1, pageSize: 20, total: items.length, hasNextPage: false })
      }
      if (url.pathname.startsWith('/api/his/v1/doctor/cases/')) {
        const caseId = url.pathname.split('/').pop()!
        const name = caseId === 'act-2' ? '在诊乙' : caseId === 'wait-2' ? '候诊乙' : '在诊甲'
        return Response.json(buildDetail(caseId, name))
      }
      if (url.pathname === '/api/his/v1/doctor/completed-cases') {
        return Response.json({ items: completedItems, page: 1, pageSize: 20, total: completedItems.length })
      }
      if (url.pathname.startsWith('/api/his/v1/doctor/completed-cases/')) {
        const caseId = url.pathname.split('/').pop()!
        const found = completedItems.find(item => item.caseId === caseId)
        if (!found) return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
        return Response.json(buildCompletedDetail(caseId, found.patient.name))
      }
      return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    }))
  }

  it('restores selected case on completed tab after reload and clears snapshot once', async () => {
    sessionStorage.setItem(RELOAD_SELECTION_KEY, JSON.stringify({
      caseId: 'done-2',
      queueTab: 'completed',
      scope: scopeKeyFor(session),
    }))
    stubApi()

    renderWorkspace()

    expect(screen.getByRole('tab', { name: /完诊/ }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '查看病例 已完诊乙' }).getAttribute('aria-pressed')).toBe('true')
      const detailRegion = screen.getByRole('region', { name: '已完诊病例详情' })
      expect(within(detailRegion).getByText('已完诊乙')).toBeTruthy()
      expect(within(detailRegion).getByText('Encounter/enc-done-2 · v2')).toBeTruthy()
    }, { timeout: 5000 })
    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })

  it('falls back to empty state when restored completed case is absent from complete single-page list', async () => {
    sessionStorage.setItem(RELOAD_SELECTION_KEY, JSON.stringify({
      caseId: 'deleted-case',
      queueTab: 'completed',
      scope: scopeKeyFor(session),
    }))
    stubApi({ completedItems: [buildCompletedItem('done-1', '已完诊甲')] })

    renderWorkspace()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '查看病例 已完诊甲' }).getAttribute('aria-pressed')).toBe('false')
      expect(screen.getByText('请选择已完诊病例')).toBeTruthy()
    })
    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })

  it('ignores reload snapshot when scope does not match', async () => {
    sessionStorage.setItem(RELOAD_SELECTION_KEY, JSON.stringify({
      caseId: 'done-2',
      queueTab: 'completed',
      scope: JSON.stringify(['other-user', 'ws-1', 'epoch-1', 'actor-doc-1', 'role-doc-1']),
    }))
    stubApi()

    renderWorkspace()

    expect(screen.getByRole('tab', { name: /在诊/ }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '在诊甲' })).toBeTruthy()
    })
    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })

  it('prefers URL caseId over stored reload snapshot', async () => {
    window.history.replaceState(null, '', '/consultation?caseId=act-2')
    sessionStorage.setItem(RELOAD_SELECTION_KEY, JSON.stringify({
      caseId: 'done-2',
      queueTab: 'completed',
      scope: scopeKeyFor(session),
    }))
    stubApi()

    renderWorkspace()

    expect(screen.getByRole('tab', { name: /在诊/ }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '在诊乙' })).toBeTruthy()
    })
    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })

  it('ignores corrupted JSON snapshot without breaking workstation entry', async () => {
    sessionStorage.setItem(RELOAD_SELECTION_KEY, '{invalid-json')
    stubApi()

    renderWorkspace()

    expect(screen.getByRole('tab', { name: /在诊/ }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '在诊甲' })).toBeTruthy()
    })
    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })

  it('clears reload snapshot on sign-out cleanup', () => {
    sessionStorage.setItem(RELOAD_SELECTION_KEY, JSON.stringify({
      caseId: 'act-2',
      queueTab: 'active',
      scope: scopeKeyFor(session),
    }))

    runSignOutCleanups()

    expect(sessionStorage.getItem(RELOAD_SELECTION_KEY)).toBeNull()
  })
})
