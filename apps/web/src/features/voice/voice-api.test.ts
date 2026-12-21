// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const BUILD_HEADER = 'X-ClinMesh-Web-Build'

function mountEntryScript(hash: string | null): void {
  document.head.querySelectorAll('script[type="module"][src*="/assets/main-"]').forEach(node => node.remove())
  if (hash === null) return
  const script = document.createElement('script')
  script.type = 'module'
  script.src = `/assets/main-${hash}.js`
  document.head.append(script)
}

describe('voice API version sync and in-flight mutation guards', () => {
  let reloadMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.resetModules()
    sessionStorage.clear()
    mountEntryScript('OldVer01')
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
    mountEntryScript(null)
  })

  it('reports X-ClinMesh-Web-Build on getVoiceConfig', async () => {
    const voiceApi = await import('./voice-api.ts')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      sttProvider: 'unavailable',
      ttsProvider: 'unavailable',
      sttAvailable: false,
      ttsAvailable: false,
      browserFallbackAllowed: false,
      serverTokenConfigured: false,
      defaultVoice: 'sambert-zhixiao-v1',
      sampleRate: 16000,
      voices: [],
      ttsOptions: [],
    }, { headers: { [BUILD_HEADER]: 'NewVer01' } })))

    await voiceApi.getVoiceConfig()
    expect(reloadMock).toHaveBeenCalledTimes(1)
  })

  it('tracks synthesizeSpeechWav and uploadRecording POST requests as in-flight mutations', async () => {
    const voiceApi = await import('./voice-api.ts')
    const versionSync = await import('../../shell/web-version-sync.ts')

    let resolveTts!: (response: Response) => void
    let resolveUpload!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/voice/tts')) {
        return new Promise<Response>(resolve => { resolveTts = resolve })
      }
      return new Promise<Response>(resolve => { resolveUpload = resolve })
    }))

    const ttsPromise = voiceApi.synthesizeSpeechWav({ text: '你好', voice: 'sambert-zhixiao-v1', rate: 1 })
    versionSync.observeServerBuildVersion('NewVer01')
    expect(reloadMock).not.toHaveBeenCalled()

    resolveTts(new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: {
        'content-type': 'audio/wav',
        'x-clinmesh-voice': 'sambert-zhixiao-v1',
        'x-clinmesh-voice-rate': '1',
        [BUILD_HEADER]: 'NewVer01',
      },
    }))
    await ttsPromise
    expect(reloadMock).toHaveBeenCalledTimes(1)

    const controller = new AbortController()
    const uploadPromise = voiceApi.uploadRecording(
      {
        caseId: 'c-1',
        sessionId: 's-1',
        businessDate: '2026-12-21',
        status: 'recording',
        pauseCount: 0,
        declinedAt: null,
        examActive: false,
        revision: 1,
      },
      new File([new Uint8Array([1])], 'a.wav', { type: 'audio/wav' }),
      controller.signal,
    )
    versionSync.observeServerBuildVersion('NewVer02')
    expect(reloadMock).toHaveBeenCalledTimes(1)

    resolveUpload(new Response(null, { status: 204, headers: { [BUILD_HEADER]: 'NewVer02' } }))
    await uploadPromise
    expect(reloadMock).toHaveBeenCalledTimes(2)
  })
})
