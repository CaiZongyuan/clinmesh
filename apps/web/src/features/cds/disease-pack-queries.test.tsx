// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  diseasePackKeys,
  invalidateDiseasePackQueries,
  invalidateDiseasePackSubjectQueries,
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

  it('serializes an action context and isolates its cache from another context', async () => {
    const actionContext = { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' } as const
    const { urls, wrapper } = setup()
    const hook = renderHook(() => useClinicalPrompts(target, scope, { timing: 'action', actionContext }), { wrapper })
    await waitFor(() => expect(hook.result.current.data).toBeDefined())
    const url = new URL(urls[0]!.url, 'http://localhost')
    expect(JSON.parse(url.searchParams.get('actionContext')!)).toEqual(actionContext)
    expect(diseasePackKeys.prompts(scope, target, { timing: 'action', actionContext })).not.toEqual(
      diseasePackKeys.prompts(scope, target, { timing: 'action', actionContext: { ...actionContext, contextKey: 'another-context' } }),
    )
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

  it('toggle posts with an idempotency key, immediately patches packs without blocking on slow refetches, and invalidates ripple queries for this subject only', async () => {
    const initialEntry = {
      activationReason: 'trigger-matched' as const, activationStatus: 'active' as const, allowedTools: [], currentStageId: null, forbiddenActions: [], localizations: {},
      manualOverride: null, manualOverrideVersion: 1, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: ['t-1'], matchedTriggers: [],
      packId: 'p-1', packType: 'full' as const, readinessTasks: [], recognitionCard: null, specialty: 'cardiology', stages: [], status: 'active' as const, titleEn: 'T', titleZh: '某专病包', version: '1',
    }
    const updatedEntry = {
      ...initialEntry,
      activationReason: 'manual-disabled' as const,
      activationStatus: 'inactive' as const,
      manualOverride: 'disabled' as const,
      manualOverrideNote: '本次不需要',
      manualOverrideVersion: 2,
    }
    let releaseSlowRefetch!: () => void
    const slowRefetch = new Promise<void>(resolve => { releaseSlowRefetch = resolve })
    const { client, urls, wrapper } = setup()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string>, method: init?.method ?? 'GET', url })
      if (url.endsWith('/toggle')) {
        return Response.json({ auditId: 'a', data: updatedEntry, effects: [], requestId: 'r', warnings: [] })
      }
      await slowRefetch
      if (url.includes('/clinical-prompts')) return Response.json(prompts)
      if (url.endsWith('/disease-packs')) return Response.json({ ...runtime, packs: [updatedEntry] })
      return Response.json({})
    }))
    client.setQueryData(diseasePackKeys.packs(scope, target), { ...runtime, packs: [initialEntry] })
    client.setQueryData(diseasePackKeys.prompts(scope, target, {}), prompts)
    client.setQueryData([...scope, target.admissionId, 'clinical-scores'], { scores: [] })
    client.setQueryData([...scope, target.admissionId, 'guideline-topics'], { items: [] })
    client.setQueryData(diseasePackKeys.packs(scope, other), runtime)
    client.setQueryData([...scope, other.admissionId, 'clinical-scores'], { scores: [] })
    client.setQueryData(['unrelated'], 1)

    const { result } = renderHook(() => useToggleDiseasePack(target, scope), { wrapper })
    // Must resolve IMMEDIATELY even while slowRefetch is still pending!
    await act(async () => {
      await result.current.mutateAsync({ expectedVersion: 1, note: '本次不需要', overrideMode: 'disabled', packId: 'p-1' })
    })
    expect(result.current.isPending).toBe(false)
    const post = urls.find(u => u.method === 'POST')
    expect(post?.url).toBe('/api/his/v1/inpatient/admissions/adm-1/disease-packs/p-1/toggle')
    expect(post?.headers?.['idempotency-key']).toMatch(/.{8,}/)
    expect(post?.body).toEqual({ input: { expectedVersion: 1, note: '本次不需要', overrideMode: 'disabled' } })
    const patched = client.getQueryData<{ packs: Array<typeof updatedEntry> }>(diseasePackKeys.packs(scope, target))
    expect(patched?.packs[0]).toMatchObject({ activationStatus: 'inactive', manualOverride: 'disabled', manualOverrideNote: '本次不需要', manualOverrideVersion: 2 })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(true)
    expect(client.getQueryState([...scope, target.admissionId, 'clinical-scores'])?.isInvalidated).toBe(true)
    expect(client.getQueryState([...scope, target.admissionId, 'guideline-topics'])?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs(scope, other))?.isInvalidated).toBe(false)
    expect(client.getQueryState([...scope, other.admissionId, 'clinical-scores'])?.isInvalidated).toBe(false)
    expect(client.getQueryState(['unrelated'])?.isInvalidated).toBe(false)
    releaseSlowRefetch()
  })

  it('toggle with replace optimistically disables replaced pack and updates outpatientSelection without regressing newer versions', async () => {
    const opTarget = { caseId: 'case-1', kind: 'outpatient' } as const
    const basePack = {
      activationReason: 'automatic-adoption' as const, activationStatus: 'active' as const, allowedTools: [], bindingStatus: 'adopted' as const, currentStageId: null, forbiddenActions: [], localizations: {},
      manualOverride: null, manualOverrideVersion: 2, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: ['t-1'], matchedTriggers: [],
      outpatientSelection: { actions: ['disable' as const], forAdvice: true, state: 'adopted' as const },
      packId: 'p-old', packType: 'full' as const, readinessTasks: [], recognitionCard: null, specialty: 'cardiology', stages: [], status: 'active' as const, titleEn: 'Old', titleZh: '旧包', version: '1',
    }
    const candidatePack = {
      ...basePack,
      activationReason: 'trigger-matched' as const,
      activationStatus: 'inactive' as const,
      bindingStatus: 'suggested' as const,
      manualOverrideVersion: 1,
      outpatientSelection: { actions: ['replace' as const], forAdvice: false, state: 'candidate' as const },
      packId: 'p-new',
      titleEn: 'New',
      titleZh: '新包',
    }
    const adoptedNewPack = {
      ...candidatePack,
      activationReason: 'manual-enabled' as const,
      activationStatus: 'active' as const,
      bindingStatus: 'adopted' as const,
      manualOverride: 'enabled' as const,
      manualOverrideVersion: 2,
    }
    let releaseSlowRefetch!: () => void
    const slowRefetch = new Promise<void>(resolve => { releaseSlowRefetch = resolve })
    const { client, wrapper } = setup()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/toggle')) {
        return Response.json({ auditId: 'a', data: adoptedNewPack, effects: [], requestId: 'r', warnings: [] })
      }
      await slowRefetch
      return Response.json({ evaluatedAt: at, packs: [adoptedNewPack], subjectId: 'case-1', subjectKind: 'outpatient' })
    }))
    client.setQueryData(diseasePackKeys.packs(scope, opTarget), {
      evaluatedAt: at,
      packs: [basePack, candidatePack],
      subjectId: 'case-1',
      subjectKind: 'outpatient',
    })

    const { result } = renderHook(() => useToggleDiseasePack(opTarget, scope), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        expectedVersion: 1,
        overrideMode: 'enabled',
        packId: 'p-new',
        replace: { expectedVersion: 2, packId: 'p-old' },
      })
    })
    const patched = client.getQueryData<{ packs: Array<typeof basePack> }>(diseasePackKeys.packs(scope, opTarget))
    const oldEntry = patched?.packs.find(pack => pack.packId === 'p-old')
    expect(oldEntry).toMatchObject({
      activationReason: 'manual-disabled',
      activationStatus: 'inactive',
      bindingStatus: 'disabled',
      manualOverride: 'disabled',
      manualOverrideVersion: 3,
      outpatientSelection: { actions: ['replace'], forAdvice: false, state: 'disabled' },
    })

    // 若缓存中旧包已有更高版本（例如并发重拉已落地），不应回退版本
    client.setQueryData(diseasePackKeys.packs(scope, opTarget), {
      evaluatedAt: at,
      packs: [{ ...basePack, manualOverrideVersion: 5 }, candidatePack],
      subjectId: 'case-1',
      subjectKind: 'outpatient',
    })
    await act(async () => {
      await result.current.mutateAsync({
        expectedVersion: 1,
        overrideMode: 'enabled',
        packId: 'p-new',
        replace: { expectedVersion: 2, packId: 'p-old' },
      })
    })
    const guarded = client.getQueryData<{ packs: Array<typeof basePack> }>(diseasePackKeys.packs(scope, opTarget))
    expect(guarded?.packs.find(pack => pack.packId === 'p-old')?.manualOverrideVersion).toBe(5)
    releaseSlowRefetch()
  })

  it('invalidateDiseasePackQueries touches this subject (plus clinical-scores and guideline-topics) only', () => {
    const { client } = setup()
    seed(client)
    client.setQueryData([...scope, target.admissionId, 'clinical-scores'], { scores: [] })
    client.setQueryData([...scope, target.admissionId, 'guideline-topics'], { items: [] })
    client.setQueryData([...scope, other.admissionId, 'clinical-scores'], { scores: [] })
    const opScope = 'outpatient-page-scope'
    const opTarget = { caseId: 'case-1', kind: 'outpatient' } as const
    client.setQueryData(['doctor-clinical-scores', opScope, 'case-1', '1', ''], { scores: [] })
    client.setQueryData(['doctor-clinical-scores', opScope, 'case-2', '1', ''], { scores: [] })

    invalidateDiseasePackQueries(client, scope, target)
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.prompts(scope, target, {}))?.isInvalidated).toBe(true)
    expect(client.getQueryState([...scope, target.admissionId, 'clinical-scores'])?.isInvalidated).toBe(true)
    expect(client.getQueryState([...scope, target.admissionId, 'guideline-topics'])?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs(scope, other))?.isInvalidated).toBe(false)
    expect(client.getQueryState([...scope, other.admissionId, 'clinical-scores'])?.isInvalidated).toBe(false)
    expect(client.getQueryState(['unrelated'])?.isInvalidated).toBe(false)

    invalidateDiseasePackQueries(client, opScope, opTarget)
    expect(client.getQueryState(['doctor-clinical-scores', opScope, 'case-1', '1', ''])?.isInvalidated).toBe(true)
    expect(client.getQueryState(['doctor-clinical-scores', opScope, 'case-2', '1', ''])?.isInvalidated).toBe(false)
  })

  it('invalidateDiseasePackSubjectQueries invalidates matching subjects regardless of scope representation', () => {
    const { client } = setup()
    const op1 = { caseId: 'case-1', kind: 'outpatient' } as const
    const op2 = { caseId: 'case-2', kind: 'outpatient' } as const
    client.setQueryData(diseasePackKeys.packs('serialized-page-scope-1', op1), runtime)
    client.setQueryData(diseasePackKeys.packs(['array-scope'], op1), runtime)
    client.setQueryData(diseasePackKeys.packs('serialized-page-scope-2', op2), runtime)
    client.setQueryData(diseasePackKeys.packs(scope, target), runtime)

    invalidateDiseasePackSubjectQueries(client, { caseId: 'case-1', kind: 'outpatient' })
    expect(client.getQueryState(diseasePackKeys.packs('serialized-page-scope-1', op1))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs(['array-scope'], op1))?.isInvalidated).toBe(true)
    expect(client.getQueryState(diseasePackKeys.packs('serialized-page-scope-2', op2))?.isInvalidated).toBe(false)
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(false)
  })

  it('dismiss posts reason and note, patches prompt cache without blocking on slow refetches, and invalidates this subject', async () => {
    const activeCard = {
      cardId: 'c-1', category: 'rule-out-checklist' as const, detail: 'd', indicator: 'info' as const, knowledgeSnapshotVersion: null, knowledgeStatus: 'auto-verified' as const,
      trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生审核',
      packId: null, packVersion: null, ruleOutItems: [], source: { label: 'l' }, status: 'active' as const, summary: 's', timing: 'encounter-open' as const,
    }
    const dismissedCard = {
      ...activeCard,
      dismissal: { auditId: 'a', dismissedAt: at, dismissedByActorId: 'doc-1', note: '临床判断不需要', reasonCode: 'clinical-judgement' as const },
      status: 'dismissed' as const,
    }
    let releaseSlowRefetch!: () => void
    const slowRefetch = new Promise<void>(resolve => { releaseSlowRefetch = resolve })
    const { client, urls, wrapper } = setup()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string>, method: init?.method ?? 'GET', url })
      if (url.endsWith('/dismiss')) return Response.json({ auditId: 'a', data: dismissedCard, effects: [], requestId: 'r', warnings: [] })
      await slowRefetch
      return Response.json(prompts)
    }))
    client.setQueryData(diseasePackKeys.prompts(scope, target, {}), { ...prompts, cards: [activeCard] })
    client.setQueryData(diseasePackKeys.prompts(scope, target, { includeDismissed: true }), { ...prompts, cards: [activeCard] })
    client.setQueryData([...scope, target.admissionId, 'clinical-scores'], { scores: [] })
    const { result } = renderHook(() => useDismissClinicalPrompt(target, scope), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'c-1', note: '临床判断不需要', reasonCode: 'clinical-judgement' })
    })
    expect(result.current.isPending).toBe(false)
    const post = urls.find(u => u.method === 'POST')
    expect(post?.url).toBe('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts/c-1/dismiss')
    expect(post?.body).toEqual({ input: { note: '临床判断不需要', reasonCode: 'clinical-judgement' } })
    expect(post?.headers?.['idempotency-key']).toMatch(/.{8,}/)
    // Default prompt cache hides dismissed card immediately; includeDismissed cache retains updated dismissal metadata
    expect(client.getQueryData<{ cards: unknown[] }>(diseasePackKeys.prompts(scope, target, {}))?.cards).toEqual([])
    expect(client.getQueryData<{ cards: Array<{ status?: string }> }>(diseasePackKeys.prompts(scope, target, { includeDismissed: true }))?.cards[0]?.status).toBe('dismissed')
    expect(client.getQueryState(diseasePackKeys.prompts(scope, target, {}))?.isInvalidated).toBe(true)
    expect(client.getQueryState([...scope, target.admissionId, 'clinical-scores'])?.isInvalidated).toBe(true)
    releaseSlowRefetch()
  })

  it('dismiss with ruleOutItemId retains items whose dismissal is null and drops dismissed item from default cache', async () => {
    const activeRuleOutCard = {
      cardId: 'c-ro', category: 'rule-out-checklist' as const, detail: 'd', indicator: 'warning' as const, knowledgeSnapshotVersion: null, knowledgeStatus: 'auto-verified' as const,
      trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生审核',
      packId: 'p-1', packVersion: '1', source: { label: 'l' }, status: 'active' as const, summary: 's', timing: 'encounter-open' as const,
      ruleOutItems: [
        { dismissal: null, id: 'ro-1', itemCodes: ['ecg'], labelZh: '心电图', purposeZh: '排查缺血', status: 'not-ordered' as const },
        { dismissal: null, id: 'ro-2', itemCodes: ['d-dimer'], labelZh: 'D-二聚体', purposeZh: '排查肺栓塞', status: 'not-ordered' as const },
      ],
    }
    const updatedCard = {
      ...activeRuleOutCard,
      ruleOutItems: [
        activeRuleOutCard.ruleOutItems[0]!,
        {
          ...activeRuleOutCard.ruleOutItems[1]!,
          dismissal: { auditId: 'a', dismissedAt: at, dismissedByActorId: 'doc-1', note: '暂不需要', reasonCode: 'clinical-judgement' as const },
        },
      ],
    }
    const { client, wrapper } = setup(url => url.endsWith('/dismiss') ? { auditId: 'a', data: updatedCard, effects: [], requestId: 'r', warnings: [] } : undefined)
    client.setQueryData(diseasePackKeys.prompts(scope, target, {}), { ...prompts, cards: [activeRuleOutCard] })
    const { result } = renderHook(() => useDismissClinicalPrompt(target, scope), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'c-ro', note: '暂不需要', reasonCode: 'clinical-judgement', ruleOutItemId: 'ro-2' })
    })
    const remaining = client.getQueryData<{ cards: Array<{ ruleOutItems: Array<{ id: string }> }> }>(diseasePackKeys.prompts(scope, target, {}))
    expect(remaining?.cards[0]?.ruleOutItems.map(item => item.id)).toEqual(['ro-1'])
  })

  it('does not invalidate when the write fails', async () => {
    const { client, wrapper } = setup()
    seed(client)
    const { result } = renderHook(() => useToggleDiseasePack(target, scope), { wrapper })
    await act(async () => { await result.current.mutateAsync({ overrideMode: 'auto', packId: 'p-1' }).catch(() => undefined) })
    expect(client.getQueryState(diseasePackKeys.packs(scope, target))?.isInvalidated).toBe(false)
  })
})
