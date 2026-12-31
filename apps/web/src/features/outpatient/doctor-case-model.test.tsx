// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diseasePackKeys, doctorClinicalScoresKey, useDiseasePacks } from '../cds/index.ts'
import { useDoctorCaseModel } from './doctor-case-model.tsx'

const session: SessionContext = {
  actor: {
    actorId: 'doctor',
    epoch: 'epoch',
    locationId: 'clinic',
    organizationId: 'hospital',
    practitionerId: 'doctor',
    practitionerRoleId: 'doctor-role',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run',
    workspaceId: 'workspace',
  },
  availableRoles: [],
  user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
}

const evaluatedAt = '2026-12-04T10:00:00+08:00'
const case1Runtime = { evaluatedAt, packs: [], subjectId: 'case-1', subjectKind: 'outpatient' }
const case2Runtime = { evaluatedAt, packs: [], subjectId: 'case-2', subjectKind: 'outpatient' }
const adm1Runtime = { evaluatedAt, packs: [], subjectId: 'adm-1', subjectKind: 'inpatient' }
const case1Prompts = {
  blockedAuditCount: 0,
  cards: [],
  evaluatedAt,
  historicalReplay: null,
  llmInvocationCount: 0,
  sideBySideGroups: [],
  subjectId: 'case-1',
  subjectKind: 'outpatient',
}

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
})

describe('useDoctorCaseModel.refreshCaseById', () => {
  it('后台失效目标病例专病包、提示与评分缓存且不阻塞刷新，也不波及其他病例或住院缓存', async () => {
    let packFetchCount = 0
    let releaseSlowRefetch: (() => void) | undefined
    const slowRefetchGate = new Promise<void>(resolve => { releaseSlowRefetch = resolve })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-1/disease-packs') {
        packFetchCount += 1
        if (packFetchCount > 1) await slowRefetchGate
        return Response.json(case1Runtime)
      }
      throw new Error(`Unexpected outpatient model request: ${url.pathname}`)
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => {
      const model = useDoctorCaseModel({
        correctionNavigation: undefined,
        locale: 'zh-CN',
        navigation: null,
        onCorrectionNavigationHandled: vi.fn(),
        onQueueViewChange: vi.fn(),
        onSelectedCaseIdChange: vi.fn(),
        queueView: 'active',
        selectedCaseId: undefined,
        session,
      })
      const packs = useDiseasePacks({ caseId: 'case-1', kind: 'outpatient' }, model.pageScope)
      return { model, packs }
    }, { wrapper })

    await waitFor(() => expect(result.current.packs.data?.subjectId).toBe('case-1'))
    expect(packFetchCount).toBe(1)

    const scope = result.current.model.pageScope
    const case1PromptsKey = diseasePackKeys.prompts(scope, { caseId: 'case-1', kind: 'outpatient' }, {})
    const case1ScoresKey = doctorClinicalScoresKey(scope, 'case-1')
    const case2PacksKey = diseasePackKeys.packs(scope, { caseId: 'case-2', kind: 'outpatient' })
    const inpatientPacksKey = diseasePackKeys.packs(['inpatient', 'workspace', 'epoch'], { admissionId: 'adm-1', kind: 'inpatient' })

    client.setQueryData(case1PromptsKey, case1Prompts)
    client.setQueryData(case1ScoresKey, { scores: [] })
    client.setQueryData(case2PacksKey, case2Runtime)
    client.setQueryData(inpatientPacksKey, adm1Runtime)

    let settled = false
    await act(async () => {
      await result.current.model.refreshCaseById('case-1')
      settled = true
    })

    // 即使专病包重算在后台挂起，refreshCaseById 仍已立即返回。
    expect(settled).toBe(true)
    await waitFor(() => expect(packFetchCount).toBe(2))
    expect(client.getQueryState(diseasePackKeys.packs(scope, { caseId: 'case-1', kind: 'outpatient' }))?.isInvalidated).toBe(true)
    expect(client.getQueryState(case1PromptsKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(case1ScoresKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(case2PacksKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(inpatientPacksKey)?.isInvalidated).toBe(false)

    releaseSlowRefetch?.()
    await waitFor(() => expect(client.isFetching({ queryKey: diseasePackKeys.packs(scope, { caseId: 'case-1', kind: 'outpatient' }) })).toBe(0))
  })

  it('先等待病例详情刷新完成，再失效完诊预检，避免旧版本预检抢先于详情返回', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      throw new Error(`Unexpected outpatient model request: ${url.pathname}`)
    }))

    const actorScope = [
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.actorId,
      session.actor.practitionerRoleId,
    ] as const
    const events: string[] = []
    let detailFetchCount = 0
    let completionFetchCount = 0
    let notifyDetailRefetchStarted!: () => void
    let releaseDetailRefetch!: () => void
    const detailRefetchStarted = new Promise<void>(resolve => { notifyDetailRefetchStarted = resolve })
    const detailRefetchGate = new Promise<void>(resolve => { releaseDetailRefetch = resolve })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => {
      const model = useDoctorCaseModel({
        correctionNavigation: undefined,
        locale: 'zh-CN',
        navigation: null,
        onCorrectionNavigationHandled: vi.fn(),
        onQueueViewChange: vi.fn(),
        onSelectedCaseIdChange: vi.fn(),
        queueView: 'active',
        selectedCaseId: undefined,
        session,
      })
      const detailProbe = useQuery({
        queryKey: ['doctor-case', ...actorScope, 'case-1', undefined],
        queryFn: async () => {
          detailFetchCount += 1
          if (detailFetchCount > 1) {
            events.push('detail:start')
            notifyDetailRefetchStarted()
            await detailRefetchGate
            events.push('detail:end')
          }
          return { version: detailFetchCount }
        },
      })
      const completionProbe = useQuery({
        queryKey: ['encounter-completion', ...actorScope, 'enc-1', '1'],
        queryFn: async () => {
          completionFetchCount += 1
          if (completionFetchCount > 1) {
            events.push('completion:start')
          }
          return { version: completionFetchCount }
        },
      })
      return { model, detailProbe, completionProbe }
    }, { wrapper })

    await waitFor(() => {
      expect(result.current.detailProbe.data?.version).toBe(1)
      expect(result.current.completionProbe.data?.version).toBe(1)
    })

    let refreshPromise!: Promise<void>
    act(() => {
      refreshPromise = result.current.model.refreshCaseById('case-1')
    })

    await detailRefetchStarted
    // 详情尚在途时，完诊预检不应提前被失效重取
    expect(completionFetchCount).toBe(1)
    expect(events).toEqual(['detail:start'])

    releaseDetailRefetch()
    await act(async () => {
      await refreshPromise
    })

    expect(completionFetchCount).toBe(2)
    expect(events).toEqual(['detail:start', 'detail:end', 'completion:start'])
  })
})
