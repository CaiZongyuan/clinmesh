// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAgentPresenceStore } from './agent-presence-store.ts'
import {
  applySafeDeepLinkQuery,
  useSpaceNavigationStore,
} from './space-navigation-store.ts'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'
import {
  dispatchPendingUiBridgeRequests,
  executeBrowserUiBridgeRequest,
  registerUiBridgeHost,
  registerUiBridgeRouter,
  resetUiBridgeRunnerStateForTests,
  resolveSafeSpaceDestination,
} from './ui-bridge-runner.ts'

afterEach(() => {
  resetUiBridgeRunnerStateForTests()
  registerUiBridgeHost(null)
  registerUiBridgeRouter(null)
  useAgentPresenceStore.getState().clearPresence()
  useSpaceNavigationStore.setState({
    pendingDataStudioTarget: null,
    pendingResearchTarget: null,
    pendingAppsTarget: null,
    pendingResearchStudySeed: null,
    assistantDrawer: {
      open: false,
      pinnedSessionId: null,
      pinnedFromSpace: null,
      handoffInFlight: false,
    },
  })
  document.body.innerHTML = ''
})

describe('resolveSafeSpaceDestination', () => {
  it('resolves valid platform spaces and subpaths using role clinical home', () => {
    expect(resolveSafeSpaceDestination({ space: 'data' }, { clinicalHomePath: '/consultation' })).toEqual({
      ok: true,
      space: 'data',
      path: '/data',
    })
    expect(resolveSafeSpaceDestination({ space: 'research' }, { clinicalHomePath: '/consultation' })).toEqual({
      ok: true,
      space: 'research',
      path: '/research',
    })
    expect(resolveSafeSpaceDestination({ space: 'clinical' }, { clinicalHomePath: '/inpatient' })).toEqual({
      ok: true,
      space: 'clinical',
      path: '/inpatient',
    })
    expect(
      resolveSafeSpaceDestination(
        { space: 'apps', appsTarget: { appId: 'app-demo', mode: 'studio' } },
        { clinicalHomePath: '/consultation' },
      ),
    ).toEqual({
      ok: true,
      space: 'apps',
      path: '/apps/app-demo/studio',
    })
    expect(
      resolveSafeSpaceDestination(
        { space: 'settings', path: '/settings/models' },
        { clinicalHomePath: '/consultation' },
      ),
    ).toEqual({
      ok: true,
      space: 'settings',
      path: '/settings/models',
    })
  })

  it('rejects external URLs, protocol-relative paths, path traversal, and API routes', () => {
    const hostilePaths = [
      'https://evil.example.com/phish',
      '//evil.example.com/steal',
      'javascript:alert(1)',
      '/data/../api/his/v1/patients',
      '/api/his/v1/patients',
      '/settings/unknown-panel',
      '/apps/demo/studio/extra',
    ]
    for (const path of hostilePaths) {
      const res = resolveSafeSpaceDestination({ path }, { clinicalHomePath: '/consultation' })
      expect(res.ok, `Expected hostile path ${path} to be rejected`).toBe(false)
    }
  })
})

describe('ui-bridge-runner full-platform control & cross-space handoff', () => {
  it('executes getPlatformState and returns live PlatformViewContext snapshot', async () => {
    useSpaceNavigationStore.getState().syncShellPlatformView({
      space: 'research',
      path: '/research',
      sectionKey: 'research',
      experienceMode: 'advanced',
    })
    useSpaceNavigationStore.getState().reportSpaceView('research', {
      activeTab: 'projects',
      availableTabs: [
        { value: 'today', label: '今日前沿', active: false },
        { value: 'projects', label: '临床研究', active: true },
      ],
      entities: { projectId: 'rproj-42' },
    })

    const res = await executeBrowserUiBridgeRequest(
      {
        requestId: 'req-state-1',
        taskId: 1,
        callId: 'tc-1',
        action: 'getPlatformState',
        payloadJson: JSON.stringify({ includeControlsSummary: false }),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { sessionId: 'sess-1', surface: 'sidebar' },
    )

    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.resultJson ?? '{}') as {
      platformView: { space: string; activeTab: string; entities: Record<string, unknown> }
    }
    expect(parsed.platformView.space).toBe('research')
    expect(parsed.platformView.activeTab).toBe('projects')
    expect(parsed.platformView.entities.projectId).toBe('rproj-42')
  })

  it('executes openSpace from /chat -> /data, pins session in drawer, sets pending target, and waits for target mount', async () => {
    useSpaceNavigationStore.getState().syncShellPlatformView({
      space: 'chat',
      path: '/chat',
      sectionKey: 'chat',
      experienceMode: 'clinical',
    })

    const navigateMock = vi.fn(async (opts: { readonly to: string }) => {
      queueMicrotask(() => {
        useSpaceNavigationStore.getState().syncShellPlatformView({
          space: 'data',
          path: opts.to,
          sectionKey: 'data',
          experienceMode: 'clinical',
        })
        useSpaceNavigationStore.getState().reportSpaceView('data', {
          activeTab: 'explorer',
          entities: { datasetKey: 'specialty_diabetes_cohort', explorerEngine: 'perspective' },
        })
      })
    })
    registerUiBridgeRouter({ navigate: navigateMock })
    registerUiBridgeHost({
      navigate: path => navigateMock({ to: path }),
      getClinicalHomePath: () => '/consultation',
    })

    const res = await executeBrowserUiBridgeRequest(
      {
        requestId: 'req-open-1',
        taskId: 1,
        callId: 'tc-open-1',
        action: 'openSpace',
        payloadJson: JSON.stringify({
          space: 'data',
          openAssistantDrawer: true,
          dataStudioTarget: {
            datasetKey: 'specialty_diabetes_cohort',
            tab: 'explorer',
            explorerEngine: 'perspective',
          },
        }),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { sessionId: 'sess-chat-99', surface: 'chat' },
    )

    expect(res.ok).toBe(true)
    expect(navigateMock).toHaveBeenCalledWith({ to: '/data' })
    const navState = useSpaceNavigationStore.getState()
    expect(navState.assistantDrawer.open).toBe(true)
    expect(navState.assistantDrawer.pinnedSessionId).toBe('sess-chat-99')
    expect(navState.assistantDrawer.pinnedFromSpace).toBe('chat')
    expect(navState.assistantDrawer.handoffInFlight).toBe(false)
    expect(navState.pendingDataStudioTarget?.datasetKey).toBe('specialty_diabetes_cohort')
    expect(navState.pendingDataStudioTarget?.explorerEngine).toBe('perspective')
  })

  it('deduplicates concurrent bridge dispatches by requestId across surfaces', async () => {
    useSpaceNavigationStore.getState().syncShellPlatformView({
      space: 'data',
      path: '/data',
      sectionKey: 'data',
      experienceMode: 'clinical',
    })
    const submitResult = vi.fn(async () => ({}))
    const req = {
      requestId: 'req-dedup-1',
      taskId: 1,
      callId: 'tc-dedup-1',
      action: 'getPlatformState' as const,
      payloadJson: JSON.stringify({ includeControlsSummary: false }),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }

    dispatchPendingUiBridgeRequests({
      sessionId: 'sess-1',
      requests: [req],
      surface: 'chat',
      submitResult,
    })
    dispatchPendingUiBridgeRequests({
      sessionId: 'sess-1',
      requests: [req],
      surface: 'sidebar',
      submitResult,
    })

    await new Promise(resolve => setTimeout(resolve, 30))
    expect(submitResult).toHaveBeenCalledTimes(1)
  })

  it('returns structured recovery when DOM write tools are called directly from /chat', async () => {
    useSpaceNavigationStore.getState().syncShellPlatformView({
      space: 'chat',
      path: '/chat',
      sectionKey: 'chat',
      experienceMode: 'clinical',
    })

    const res = await executeBrowserUiBridgeRequest(
      {
        requestId: 'req-chat-fill-1',
        taskId: 1,
        callId: 'tc-chat-fill-1',
        action: 'stage',
        payloadJson: JSON.stringify({ changes: [{ ref: 'chiefComplaint', value: '胸闷' }] }),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { sessionId: 'sess-chat-1', surface: 'chat' },
    )

    expect(res.ok).toBe(false)
    expect(res.error).toContain('ui_open_space')
  })

  it('switches SegmentedControl tabs via DOM fallback in clinmeshUiAgentBridge.navigate', async () => {
    const clicked: string[] = []
    const container = document.createElement('div')
    container.setAttribute('data-slot', 'segmented-control')
    container.setAttribute('role', 'radiogroup')
    const btn1 = document.createElement('button')
    btn1.setAttribute('role', 'radio')
    btn1.setAttribute('data-slot', 'segmented-control-item')
    btn1.setAttribute('data-value', 'overview')
    btn1.textContent = '数据目录与资产'
    const btn2 = document.createElement('button')
    btn2.setAttribute('role', 'radio')
    btn2.setAttribute('data-slot', 'segmented-control-item')
    btn2.setAttribute('data-value', 'explorer')
    btn2.textContent = '队列探索与 Table 1'
    btn2.addEventListener('click', () => clicked.push('explorer'))
    container.append(btn1, btn2)
    document.body.append(container)

    const result = await clinmeshUiAgentBridge.navigate('explorer')
    expect(result.ok).toBe(true)
    expect(clicked).toEqual(['explorer'])
  })

  it('parses deep-link query parameters into cross-space targets', () => {
    expect(applySafeDeepLinkQuery('/data?tab=explorer&dataset=nhanes_2017&engine=mosaic')).toBe('/data')
    expect(useSpaceNavigationStore.getState().pendingDataStudioTarget).toEqual({
      datasetKey: 'nhanes_2017',
      tab: 'explorer',
      explorerEngine: 'mosaic',
    })

    expect(applySafeDeepLinkQuery('/research?tab=projects&projectId=rproj-9&q=SGLT2')).toBe('/research')
    expect(useSpaceNavigationStore.getState().pendingResearchTarget).toEqual({
      tab: 'projects',
      projectId: 'rproj-9',
      searchQuery: 'SGLT2',
    })
  })

  it('preserves child-before-parent reportSpaceView state when switching spaces', () => {
    const store = useSpaceNavigationStore.getState()
    store.syncShellPlatformView({
      space: 'chat',
      path: '/chat',
      sectionKey: 'chat',
      experienceMode: 'clinical',
    })

    // Child DataStudio effect fires BEFORE parent WorkspaceShell effect updates space to 'data'
    store.reportSpaceView('data', {
      activeTab: 'explorer',
      availableTabs: [
        { value: 'overview', label: '概览', active: false },
        { value: 'explorer', label: '队列探索', active: true },
      ],
      entities: { datasetKey: 'specialty_diabetes_cohort', explorerEngine: 'perspective' },
    })

    store.syncShellPlatformView({
      space: 'data',
      path: '/data',
      sectionKey: 'data',
      experienceMode: 'clinical',
    })

    const snap = useSpaceNavigationStore.getState().getPlatformViewSnapshot()
    expect(snap.space).toBe('data')
    expect(snap.activeTab).toBe('explorer')
    expect(snap.availableTabs).toHaveLength(2)
    expect(snap.entities.datasetKey).toBe('specialty_diabetes_cohort')
    expect(snap.entities.explorerEngine).toBe('perspective')
  })
})
