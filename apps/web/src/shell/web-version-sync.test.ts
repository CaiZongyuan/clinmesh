// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const BUILD_HEADER = 'X-ClinMesh-Web-Build'
const RELOAD_KEY = 'clinmesh.workspace-reload:v1'

function mountEntryScript(hash: string | null): HTMLScriptElement | null {
  document.head.querySelectorAll('script[type="module"][src*="/assets/main-"]').forEach(node => node.remove())
  if (hash === null) return null
  const script = document.createElement('script')
  script.type = 'module'
  script.src = `/assets/main-${hash}.js`
  document.head.append(script)
  return script
}

async function loadModules() {
  vi.resetModules()
  const transport = await import('./api-transport.ts')
  const sectionError = await import('./section-error.ts')
  return { transport, sectionError }
}

function jsonWithBuild(body: unknown, build: string | null, status = 200): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (build !== null) headers[BUILD_HEADER] = build
  return new Response(JSON.stringify(body), { status, headers })
}

describe('web build version skew detection and safe silent reload', () => {
  let reloadMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    document.body.innerHTML = ''
    reloadMock = vi.fn()
    vi.stubGlobal('location', {
      origin: window.location.origin,
      pathname: '/consultation',
      search: '',
      reload: reloadMock,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    sessionStorage.clear()
    document.body.innerHTML = ''
    mountEntryScript(null)
  })

  it('does not reload when build matches, header is missing/invalid, or in dev mode', async () => {
    const { transport } = await loadModules()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'OldVer01'))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, null))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'invalid-hash!'))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'NewVer01'))
    vi.stubGlobal('fetch', fetchMock)

    mountEntryScript('OldVer01')
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    await transport.apiGet('/api/test/2', z.object({ ok: z.literal(true) }))
    await transport.apiGet('/api/test/3', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    mountEntryScript(null)
    await transport.apiGet('/api/test/4', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()
  })

  it('reloads silently when idle including when strict schema validation rejects the new server payload', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonWithBuild({ ok: true, identity: { name: '新增字段' } }, 'NewVer01'),
    ))

    await expect(
      transport.apiGet('/api/test/strict', z.strictObject({ ok: z.literal(true) })),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' })

    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it('reloads at most once per build pair and allows a reload for a later build or subsequent chunk error', async () => {
    const { transport, sectionError } = await loadModules()
    mountEntryScript('OldVer01')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'NewVer01'))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'NewVer01'))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'NewVer02')))

    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(RELOAD_KEY)).toBeTruthy()

    // Same server build after reload fails to replace index.html must not loop.
    await transport.apiGet('/api/test/2', z.object({ ok: z.literal(true) }))
    expect(reloadMock).toHaveBeenCalledTimes(1)

    // Upgrading to a newer build permits another single reload.
    await transport.apiGet('/api/test/3', z.object({ ok: z.literal(true) }))
    expect(reloadMock).toHaveBeenCalledTimes(2)

    // After booting into NewVer02, a missing-chunk reload on NewVer02 is still allowed once.
    mountEntryScript('NewVer02')
    sectionError.reloadOnce()
    expect(reloadMock).toHaveBeenCalledTimes(3)
    sectionError.reloadOnce()
    expect(reloadMock).toHaveBeenCalledTimes(3)
  })

  it('does not reload when sessionStorage is unavailable', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')
    vi.stubGlobal('sessionStorage', {
      getItem() { throw new Error('storage blocked') },
      setItem() { throw new Error('storage blocked') },
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))

    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()
  })

  it('waits until in-flight mutation finishes before reloading', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    let resolveMutation!: (response: Response) => void
    const mutationPromise = new Promise<Response>(resolve => { resolveMutation = resolve })
    const fetchMock = vi.fn((path: string) => {
      if (path === '/api/test/mutate') return mutationPromise
      return Promise.resolve(jsonWithBuild({ ok: true }, 'NewVer01'))
    })
    vi.stubGlobal('fetch', fetchMock)

    const writing = transport.apiMutation('/api/test/mutate', z.object({ ok: z.literal(true) }), { a: 1 })
    await transport.apiGet('/api/test/read', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    resolveMutation(jsonWithBuild({ ok: true }, 'NewVer01'))
    await writing
    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it('waits until editable focus leaves and does not reload while tabbing between inputs', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    const first = document.createElement('textarea')
    const second = document.createElement('div')
    second.setAttribute('contenteditable', 'true')
    second.tabIndex = 0
    document.body.append(first, second)
    first.focus()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    // Moving focus directly to another editable field must not trigger reload.
    first.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: second }))
    second.focus()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(reloadMock).not.toHaveBeenCalled()

    // Leaving editable focus triggers reload.
    second.blur()
    second.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    await vi.waitFor(() => {
      expect(reloadMock).toHaveBeenCalledTimes(1)
    })
  })

  it('does not block reload on non-editable controls such as checkboxes or readonly inputs', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')
    const readonlyInput = document.createElement('input')
    readonlyInput.readOnly = true
    document.body.append(readonlyInput)
    readonlyInput.focus()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it('waits until open dialogs and expanded consultation widget close before reloading', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)

    const pip = document.createElement('aside')
    pip.setAttribute('data-consultation-pip', '')
    document.body.append(pip)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    dialog.remove()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(reloadMock).not.toHaveBeenCalled()

    // Collapsed pill must not keep blocking once expanded pip closes.
    const pill = document.createElement('div')
    pill.setAttribute('data-consultation-pill', '')
    document.body.append(pill)
    pip.remove()

    await vi.waitFor(() => {
      expect(reloadMock).toHaveBeenCalledTimes(1)
    })
  })

  it('waits while aria-modal dialog is visible and reloads when hidden', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    document.body.append(modal)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    modal.setAttribute('aria-hidden', 'true')
    await vi.waitFor(() => {
      expect(reloadMock).toHaveBeenCalledTimes(1)
    })
  })

  it('re-checks pending reload on visibilitychange', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    const input = document.createElement('input')
    input.type = 'text'
    document.body.append(input)
    input.focus()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonWithBuild({ ok: true }, 'NewVer01')))
    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      expect(reloadMock).toHaveBeenCalledTimes(1)
    } finally {
      Reflect.deleteProperty(document, 'activeElement')
    }
  })

  it('keeps a pending reload if a late or cached response still reports the old build before safe window', async () => {
    const { transport } = await loadModules()
    mountEntryScript('OldVer01')

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'NewVer01'))
      .mockResolvedValueOnce(jsonWithBuild({ ok: true }, 'OldVer01')))

    await transport.apiGet('/api/test/1', z.object({ ok: z.literal(true) }))
    await transport.apiGet('/api/test/2', z.object({ ok: z.literal(true) }))
    expect(reloadMock).not.toHaveBeenCalled()

    dialog.remove()
    await vi.waitFor(() => {
      expect(reloadMock).toHaveBeenCalledTimes(1)
    })
  })

  it('runs registered beforeReload hooks only when reload actually proceeds', async () => {
    const { sectionError } = await loadModules()
    const versionSync = await import('./web-version-sync.ts')
    mountEntryScript('OldVer01')
    const hook = vi.fn()
    const unregister = versionSync.registerBeforeReload(hook)
    try {
      expect(sectionError.reloadOnce('OldVer01->NewVer01')).toBe(true)
      expect(hook).toHaveBeenCalledTimes(1)
      expect(reloadMock).toHaveBeenCalledTimes(1)

      // Duplicate guard skips both hook and reload.
      expect(sectionError.reloadOnce('OldVer01->NewVer01')).toBe(false)
      expect(hook).toHaveBeenCalledTimes(1)
      expect(reloadMock).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })
})
