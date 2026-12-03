// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  diseasePackKeys,
  invalidateDiseasePackQueries,
  useClinicalPrompts,
  useDiseasePacks,
  useDismissClinicalPrompt,
  useRefetchDiseasePacksOnChange,
  useToggleDiseasePack,
} from './disease-pack-queries.ts'

const scope = ['inpatient', 'ws', 1, 'role'] as const
const target = { admissionId: 'adm-1', kind: 'inpatient' } as const
const other = { admissionId: 'adm-2', kind: 'inpatient' } as const
const at = '2026-11-28T10:00:00+08:00'
const runtime = { evaluatedAt: at, packs: [], subjectId: 'adm-1', subjectKind: 'inpatient' }
const prompts = { blockedAuditCount: 0, cards: [], evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'adm-1', subjectKind: 'inpatient' }

function setup(handler?: (url: string, init?: RequestInit) => unknown) {
  const urls: Array<{ body?: unknown; headers?: Record<string, string>; method: string; url: string }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    urls.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string>, method: init?.method ?? 'GET', url })
    const custom = handler?.(url, init)
    if (custom !== undefined) return Response.json(custom)
    if (url.includes('/clinical-prompts')) return Response.json(prompts)
    if (url.endsWith('/disease-packs')) return Response.json(runtime)
    return new Response(JSON.stringify({ error: { code: 'X', message: 'x' } }), { status: 500 })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, urls, wrapper }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('disease pack query keys', () => {
  it('are stable per subject and revision, and distinct across subjects, queries and revisions', () => {
    expect(diseasePackKeys.packs(scope, target, 'r1')).toEqual(diseasePackKeys.packs(scope, { ...target }, 'r1'))
    expect(diseasePackKeys.packs(scope, target, 'r1')).not.toEqual(diseasePackKeys.packs(scope, target, 'r2'))
    expect(diseasePackKeys.packs(scope, target)).not.toEqual(diseasePackKeys.packs(scope, other))
    expect(diseasePackKeys.prompts(scope, target, { timing: 'order-sign' })).not.toEqual(diseasePackKeys.prompts(scope, target, { timing: 'discharge' }))
    for (const key of [diseasePackKeys.packs(scope, target, 'r'), diseasePackKeys.prompts(scope, target, {}, 'r')]) {
      expect(key.slice(0, diseasePackKeys.subject(scope, target).length)).toEqual(diseasePackKeys.subject(scope, target))
    }
  })
})

describe('disease pack read hooks', () => {
  it('fetch on mount, never poll, and always refetch when reopened', async () => {
    const { client, urls, wrapper } = setup()
    const { result } = renderHook(() => useDiseasePacks(target, scope), { wrapper })
    await waitFor(() => expect(result.current.data?.subjectId).toBe('adm-1'))
    expect(urls.map(u => u.url)).toEqual(['/api/his/v1/inpatient/admissions/adm-1/disease-packs'])
    const options = client.getQueryCache().findAll()[0]?.observers[0]?.options
    expect(options?.refetchInterval).toBeUndefined()
    expect(options?.refetchOnMount).toBe('always')
    expect(options?.staleTime).toBe(0)
  })

  it('does not fetch when disabled', async () => {
    const { urls, wrapper } = setup()
    renderHook(() => useDiseasePacks(target, scope, { enabled: false }), { wrapper })
    renderHook(() => useClinicalPrompts(target, scope, {}, { enabled: false }), { wrapper })
    await act(async () => { await Promise.resolve() })
    expect(urls).toEqual([])
  })

  it('refetches when the caller revision changes (outpatient reuses the awaiting-report polling signal)', async () => {
    const { urls, wrapper } = setup()
    const { rerender, result } = renderHook(({ revision }) => useDiseasePacks(target, scope, { revision }), { initialProps: { revision: 'a' }, wrapper })
    await waitFor(() => expect(result.current.data).toBeDefined())
    rerender({ revision: 'b' })
    await waitFor(() => expect(urls).toHaveLength(2))
  })

  it('keeps the previous data while a changed revision refetches (no flash)', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const { urls, wrapper } = setup()
    const base = globalThis.fetch
    const { rerender, result } = renderHook(({ revision }) => useDiseasePacks(target, scope, { revision }), { initialProps: { revision: 'a' }, wrapper })
    await waitFor(() => expect(result.current.data).toBeDefined())
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof fetch>) => { await gate; return base(...args) }))
    rerender({ revision: 'b' })
    await act(async () => { await Promise.resolve() })
    expect(result.current.data?.subjectId).toBe('adm-1')
    expect(result.current.isPlaceholderData).toBe(true)
    release?.()
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false))
    expect(urls.length).toBeGreaterThanOrEqual(2)
  })

  it('does not carry data over to another admission', async () => {
    const { wrapper } = setup()
    const { rerender, result } = renderHook(({ t }) => useDiseasePacks(t, scope), { initialProps: { t: target as typeof target | typeof other }, wrapper })
    await waitFor(() => expect(result.current.data).toBeDefined())
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)))
    rerender({ t: other })
    expect(result.current.data).toBeUndefined()
  })

  it('reads prompts with its query', async () => {
    const { urls, wrapper } = setup()
    const p = renderHook(() => useClinicalPrompts(target, scope, { timing: 'discharge' }), { wrapper })
    await waitFor(() => expect(p.result.current.data?.cards).toEqual([]))
    expect(urls.map(u => u.url)).toEqual(['/api/his/v1/inpatient/admissions/adm-1/clinical-prompts?timing=discharge'])
  })
})

describe('useRefetchDiseasePacksOnChange', () => {
  it('invalidates this subject once when the tab changes, not on first render or unrelated rerenders', async () => {
    const { client, wrapper } = setup()
    client.setQueryData(diseasePackKeys.packs(scope, target), runtime)
    client.setQueryData(diseasePackKeys.packs(scope, other), runtime)
    const { rerender } = renderHook(({ tab }) => useRefetchDiseasePacksOnChange(target, scope, tab), { initialProps: { tab: 'orders' }, wrapper })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(false)
    rerender({ tab: 'orders' })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(false)
    rerender({ tab: 'record' })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs(scope, other))?.isInvalidated).toBe(false)
  })
})

describe('disease pack write hooks', () => {
  const seed = (client: QueryClient) => {
    client.setQueryData(diseasePackKeys.packs(scope, target), runtime)
    client.setQueryData(diseasePackKeys.prompts(scope, target, {}), prompts)
    client.setQueryData(diseasePackKeys.packs(scope, other), runtime)
    client.setQueryData(['unrelated'], 1)
  }

  it('toggle posts with an idempotency key and invalidates only this subject on success', async () => {
    const entry = {
      activationReason: 'manual-disabled', activationStatus: 'inactive', allowedTools: [], currentStageId: null, forbiddenActions: [], localizations: {},
      manualOverride: 'disabled', manualOverrideVersion: 2, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [],
      packId: 'p-1', packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'cardiology', stages: [], status: 'active', titleEn: 'T', titleZh: '某专病包', version: '1',
    }
    const { client, urls, wrapper } = setup(url => url.endsWith('/toggle') ? { auditId: 'a', data: entry, effects: [], requestId: 'r', warnings: [] } : undefined)
    seed(client)
    const { result } = renderHook(() => useToggleDiseasePack(target, scope), { wrapper })
    await act(async () => { await result.current.mutateAsync({ expectedVersion: 1, overrideMode: 'disabled', packId: 'p-1' }).catch(() => undefined) })
    const post = urls.find(u => u.method === 'POST')
    expect(post?.url).toBe('/api/his/v1/inpatient/admissions/adm-1/disease-packs/p-1/toggle')
    expect(post?.headers?.['idempotency-key']).toMatch(/.{8,}/)
    expect(post?.body).toEqual({ input: { expectedVersion: 1, overrideMode: 'disabled' } })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs(scope, other))?.isInvalidated).toBe(false)
  })

  it('invalidateDiseasePackQueries touches this subject only', () => {
    const { client } = setup()
    seed(client)
    invalidateDiseasePackQueries(client, scope, target)
    const invalidated = client.getQueryCache().getAll().filter(q => q.state.isInvalidated).map(q => JSON.stringify(q.queryKey))
    expect(invalidated).toHaveLength(2)
    expect(invalidated.every(k => k.includes('adm-1'))).toBe(true)
    expect(client.getQueryState(['unrelated'])?.isInvalidated).toBe(false)
  })

  it('dismiss posts reason and note then invalidates this subject', async () => {
    const card = {
      cardId: 'c-1', category: 'rule-out-checklist', detail: 'd', indicator: 'info', knowledgeSnapshotVersion: null, knowledgeStatus: 'auto-verified', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生检查，仅用于仿真',
      packId: null, packVersion: null, source: { label: 'l' }, summary: 's', timing: 'encounter-open',
    }
    const { client, urls, wrapper } = setup(url => url.endsWith('/dismiss') ? { auditId: 'a', data: card, effects: [], requestId: 'r', warnings: [] } : undefined)
    seed(client)
    const { result } = renderHook(() => useDismissClinicalPrompt(target, scope), { wrapper })
    await act(async () => { await result.current.mutateAsync({ cardId: 'c-1', note: '临床判断不需要', reasonCode: 'clinical-judgement' }).catch(() => undefined) })
    const post = urls.find(u => u.method === 'POST')
    expect(post?.url).toBe('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts/c-1/dismiss')
    expect(post?.body).toEqual({ input: { note: '临床判断不需要', reasonCode: 'clinical-judgement' } })
    expect(post?.headers?.['idempotency-key']).toMatch(/.{8,}/)
    expect(client.getQueryState(diseasePackKeys.prompts(scope, target, {}))?.isInvalidated).toBe(true)
  })

  it('does not invalidate when the write fails', async () => {
    const { client, wrapper } = setup()
    seed(client)
    const { result } = renderHook(() => useToggleDiseasePack(target, scope), { wrapper })
    await act(async () => { await result.current.mutateAsync({ overrideMode: 'auto', packId: 'p-1' }).catch(() => undefined) })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(false)
  })
})
