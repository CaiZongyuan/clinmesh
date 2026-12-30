import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import { QueryClient } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { subscribeDoctorEvents } from './workspace-events.ts'

const actor = { workspaceId: 'ws', epoch: 'epoch', actorId: 'doctor', practitionerRoleId: 'role', roleCode: 'outpatient-doctor', scenarioRunId: 'run' } as const

it('resumes after the last complete frame, ignores late frames and scopes gap reads to the current doctor', async () => {
  const client = new QueryClient()
  const scope = ['ws', 'epoch', 'doctor', 'role'] as const
  const queue = ['doctor-queue', ...scope, 'waiting', 1]
  const detail = ['doctor-case', ...scope, 'case']
  const draft = ['clinical-proposal', 'changeset', 'outpatient', 'case']
  const review = ['doctor-encounter-review', 'case']
  const pageScope = JSON.stringify(['user', 'ws', 'epoch', 'doctor', 'role', 'case'])
  const externalDocs = ['external-documents', pageScope, 'case']
  const factLedger = ['clinical-fact-ledger', pageScope, 'outpatient', 'case']
  const foreign = ['doctor-queue', 'ws', 'epoch', 'doctor', 'other']
  for (const key of [queue, detail, draft, review, externalDocs, factLedger, foreign]) client.setQueryData(key, 'existing')
  const invalid = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
  const fetches: string[] = []
  const event = (n: number) => JSON.stringify({ type: 'invalidate', cursor: `${n}.token`, event: {
    family: 'outpatient', subjectId: 'case', revision: n,
  } }) + '\n'
  const requests: RequestInit[] = []
  let feed!: ReadableStreamDefaultController<Uint8Array>
  const send = (line: string) => feed.enqueue(new TextEncoder().encode(line))
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    fetches.push(url)
    requests.push(options)
    return new Response(new ReadableStream({ start(controller) { feed = controller } }))
  })
  const stop = subscribeDoctorEvents(client, 'user', actor, () => 'case')
  try {
    expect(new Headers(requests[0]?.headers).get(PRACTITIONER_ROLE_HEADER)).toBe('role')
    expect(fetches).toEqual(['/api/his/v1/workspace/events'])
    send(event(4).slice(0, 12))
    send(event(4).slice(12))
    await vi.waitFor(() => expect([queue, detail, draft, review, externalDocs, factLedger, foreign].map(invalid)).toEqual([true, true, true, true, true, true, false]))
    client.setQueryData(detail, 'fresh')
    send(event(4) + event(2) + event(5).replace('5.token', 'bad') + event(6).slice(0, 10))
    feed.close()
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 3000 })
    expect(new Headers(requests[1]?.headers).get('last-event-id')).toBe('4.token')
    expect(invalid(detail)).toBe(false)
    send('{"type":"gap","cursor":"0.new"}\n')
    await vi.waitFor(() => expect(invalid(detail)).toBe(true))
    expect(invalid(foreign)).toBe(false)
  } finally {
    stop()
    vi.unstubAllGlobals()
    client.clear()
  }
  expect(requests[1]?.signal?.aborted).toBe(true)
})

it.each([
  { type: 'invalidate', cursor: '1.token', event: { family: 'outpatient', subjectId: 'case', revision: 1 } },
  { type: 'gap', cursor: '0.new' },
])('invalidates completion without an encounter version change on $type', async frame => {
  const client = new QueryClient()
  const detail = ['doctor-case', 'ws', 'epoch', 'doctor', 'role', 'case']
  const completion = ['encounter-completion', 'ws', 'epoch', 'doctor', 'role', 'encounter', '7']
  const personal = ['personal-items', 'ws', 'epoch', 'doctor', 'role']
  const otherRole = ['personal-items', 'ws', 'epoch', 'doctor', 'other']
  for (const key of [personal, otherRole]) client.setQueryData(key, { items: [] })
  const foreign = ['encounter-completion', 'ws', 'epoch', 'doctor', 'other', 'encounter', '7']
  client.setQueryData(detail, { encounter: { id: 'encounter', versionId: '7' } })
  for (const key of [completion, foreign]) client.setQueryData(key, { eligible: true })
  vi.stubGlobal('fetch', () => new Response(JSON.stringify(frame) + '\n'))
  const stop = subscribeDoctorEvents(client, 'user', actor, () => 'case')
  try {
    await vi.waitFor(() => expect(client.getQueryState(detail)?.isInvalidated).toBe(true))
    expect(client.getQueryState(completion)?.isInvalidated).toBe(true)
    expect(client.getQueryState(personal)?.isInvalidated).toBe(true)
    expect(client.getQueryState(otherRole)?.isInvalidated).toBe(false)
    expect(client.getQueryState(foreign)?.isInvalidated).toBe(false)
  } finally {
    stop()
    vi.unstubAllGlobals()
    client.clear()
  }
})

it('refreshes only the selected completed detail on events and gaps', async () => {
  const client = new QueryClient()
  const scope = ['ws', 'epoch', 'doctor', 'role'] as const
  const detail = ['doctor-completed-case', ...scope, 'case']
  const other = ['doctor-completed-case', ...scope, 'other']
  const downstream = ['completed-downstream', 'user', actor, 'case']
  const unrelated = [
    ['completed-downstream', 'other', actor, 'case'],
    ['completed-downstream', 'user', { ...actor, practitionerRoleId: 'another' }, 'case'],
    ['completed-downstream', 'user', actor, 'other'],
  ]
  for (const key of unrelated) client.setQueryData(key, 'other')
  client.setQueryData(other, 'other')
  let feed!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal('fetch', () => new Response(new ReadableStream({ start(controller) { feed = controller } })))
  let selected = 'case'
  const stop = subscribeDoctorEvents(client, 'user', actor, () => selected)
  try {
    for (const frame of [
      { type: 'invalidate', cursor: '1.token', event: { family: 'outpatient', subjectId: 'case', revision: 1 } },
      { type: 'gap', cursor: '0.new' },
    ]) {
      client.setQueryData(detail, 'fresh')
      client.setQueryData(downstream, 'fresh')
      feed.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'))
      await vi.waitFor(() => expect(client.getQueryState(detail)?.isInvalidated).toBe(true))
      expect(client.getQueryState(other)?.isInvalidated).toBe(false)
      expect(client.getQueryState(downstream)?.isInvalidated).toBe(true)
      for (const key of unrelated) expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    }
    selected = 'other'
    client.setQueryData(detail, 'fresh')
    client.setQueryData(downstream, 'fresh')
    feed.enqueue(new TextEncoder().encode('{"type":"gap","cursor":"0.switched"}\n'))
    await vi.waitFor(() => expect(client.getQueryState(other)?.isInvalidated).toBe(true))
    expect(client.getQueryState(detail)?.isInvalidated).toBe(false)
    expect(client.getQueryState(downstream)?.isInvalidated).toBe(false)
  } finally {
    stop()
    feed.close()
    vi.unstubAllGlobals()
    client.clear()
  }
})

it('候诊时未选择患者也立即刷新快进后的业务时钟', async () => {
  const client = new QueryClient()
  const key = ['workspace', 'clock']
  client.setQueryData(key, { now: '2026-12-20T08:00:00+08:00' })
  const frame = { type: 'invalidate', cursor: '1.token', event: { family: 'clock', subjectId: 'ws', revision: 1 } }
  vi.stubGlobal('fetch', () => new Response(JSON.stringify(frame) + '\n'))
  const stop = subscribeDoctorEvents(client, 'user', actor, () => undefined)
  try {
    await vi.waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true))
  } finally {
    stop()
    vi.unstubAllGlobals()
    client.clear()
  }
})

it('接诊中收到常规 clock 事件仅刷新时钟与病例基础查询，不穿透失效草稿与右侧建议缓存', async () => {
  const client = new QueryClient()
  const scope = ['ws', 'epoch', 'doctor', 'role'] as const
  const pageScope = JSON.stringify(['user', 'ws', 'epoch', 'doctor', 'role', 'case'])
  const clockKey = ['workspace', 'clock']
  const detailKey = ['doctor-case', ...scope, 'case']
  const draftKey = ['clinical-proposal', 'changeset', 'outpatient', 'case']
  const reviewKey = ['doctor-encounter-review', 'case']
  const externalDocsKey = ['external-documents', pageScope, 'case']
  const factLedgerKey = ['clinical-fact-ledger', pageScope, 'outpatient', 'case']
  const promptsKey = ['disease-pack', pageScope, 'outpatient', 'case', 'prompts', [], null]
  for (const key of [clockKey, detailKey, draftKey, reviewKey, externalDocsKey, factLedgerKey, promptsKey]) {
    client.setQueryData(key, 'fresh')
  }
  const frame = { type: 'invalidate', cursor: '1.token', event: { family: 'clock', subjectId: 'ws', revision: 1 } }
  vi.stubGlobal('fetch', () => new Response(JSON.stringify(frame) + '\n'))
  const stop = subscribeDoctorEvents(client, 'user', actor, () => 'case')
  try {
    await vi.waitFor(() => expect(client.getQueryState(clockKey)?.isInvalidated).toBe(true))
    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(draftKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(reviewKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(externalDocsKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(factLedgerKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(promptsKey)?.isInvalidated).toBe(false)
  } finally {
    stop()
    vi.unstubAllGlobals()
    client.clear()
  }
})

it('上报 SSE 重连响应头中的 X-ClinMesh-Web-Build', async () => {
  vi.stubGlobal('document', {
    ...globalThis.document,
    head: undefined,
    querySelector: (selector: string) => selector.includes('/assets/main-')
      ? { src: 'http://localhost/assets/main-OldVer01.js' }
      : null,
    activeElement: null,
    querySelectorAll: () => [],
  })
  const reload = vi.fn()
  vi.stubGlobal('location', { origin: 'http://localhost', pathname: '/consultation', search: '', reload })
  const store = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  })
  vi.stubGlobal('fetch', () => new Response('', {
    headers: { 'X-ClinMesh-Web-Build': 'NewVer01' },
  }))
  const client = new QueryClient()
  const stop = subscribeDoctorEvents(client, 'user', actor, () => undefined)
  try {
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  } finally {
    stop()
    vi.unstubAllGlobals()
    client.clear()
  }
})
