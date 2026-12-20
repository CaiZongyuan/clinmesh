// @vitest-environment jsdom
import { roleCodeSchema, type SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type DeploymentPolicy,
} from '@clinmesh/contracts/runtime-assembly'
import { Button } from '@clinmesh/ui/components/button'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LLM_SETTINGS,
  readLlmSettings,
} from '../../shell/llm-settings-storage.ts'
import {
  deleteLlmCredential,
  isDeploymentPolicyAllowedInMatrix,
  purgeLegacyBrowserCredentials,
  saveLlmCredential,
} from '../../shell/runtime-capabilities.ts'
import { ModelsSettingsPage } from '../settings/models-settings-page.tsx'
import { purgeLegacyVoiceCredentialsFromStorage } from '../voice/index.ts'
import { useSpeechPlayback } from '../voice/use-speech-playback.ts'
import { useVoiceCapture } from '../voice/use-voice-capture.ts'
import { readVoiceSettings } from '../voice/voice-settings-storage.ts'
import { ModulesAndPacksSettingsPage } from './modules-and-packs-settings-page.tsx'

const adminSession: SessionContext = {
  actor: {
    actorId: 'actor-admin',
    epoch: 'epoch-1',
    locationId: 'loc-1',
    organizationId: 'org-1',
    practitionerId: 'prac-admin',
    practitionerRoleId: 'pr-admin',
    roleCode: 'administrator',
    scenarioRunId: 'run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    {
      code: 'administrator',
      id: 'pr-admin',
      locationId: 'loc-1',
      organizationId: 'org-1',
      practitionerId: 'prac-admin',
      practitionerName: '系统管理员',
    },
  ],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-admin',
    name: '系统管理员',
  },
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

function buildCapabilityMatrix(
  overrides: Partial<Record<(typeof DEPLOYMENT_POLICY_KEYS)[number], boolean>> = {},
  launchSignature: CapabilityMatrixResponse['launchSignature'] = 'disabled',
): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map((portKey, idx) => ({
      portKey,
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
      ...(idx === 0 ? { syncStatus: 'ok' as const } : {}),
      ...(idx === 1 ? { syncStatus: 'interrupted' as const } : {}),
    })),
    plugins: [
      { moduleId: 'drg-cn', enabled: true },
      { moduleId: 'remote-distribution', enabled: false },
      { moduleId: 'voice', enabled: true },
      { moduleId: 'fhir-interop', enabled: false },
      { moduleId: 'collaboration-canvas', enabled: false },
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: false },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: overrides[item] ?? true,
    })),
    launchSignature,
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function VoicePolicyHarness({ policyDisabled }: { policyDisabled: boolean }) {
  const capture = useVoiceCapture({
    sttProvider: 'web-speech',
    locale: 'zh-CN',
    policyDisabled,
    onFinal: () => {},
  })
  const playback = useSpeechPlayback({
    ttsProvider: 'web-speech',
    locale: 'zh-CN',
    policyDisabled,
  })
  return (
    <div>
      <Button
        data-testid="start-web-speech-btn"
        onClick={() => { void capture.startContinuous() }}
        type="button"
      >
        Start
      </Button>
      <Button
        data-testid="start-web-tts-btn"
        onClick={() => { void playback.speak('msg-1', '请配合深呼吸检查。') }}
        type="button"
      >
        Speak
      </Button>
      <span data-testid="voice-capture-status">{capture.status}</span>
      <span data-testid="voice-playback-speaking">{playback.isSpeaking ? 'yes' : 'no'}</span>
      {capture.error ? <div data-testid="voice-capture-error">{capture.error}</div> : null}
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

describe('W2-8 browser credential purge, policy-closed UI, and admin settings page', () => {
  it('purges legacy browser LLM and voice API keys from localStorage and sessionStorage while keeping non-secret preferences', () => {
    window.localStorage.setItem('clinmesh.llm-settings:v1', JSON.stringify({
      ...DEFAULT_LLM_SETTINGS,
      mockMode: true,
      apiKey: 'sk-legacy-llm-secret-1111',
    }))
    window.localStorage.setItem('clinmesh.voice-settings:v1', JSON.stringify({
      apiKey: 'sk-legacy-voice-secret-2222',
      workspace: 'ws-clinic',
      autoSpeakPatient: false,
      preferredVoice: 'auto',
      speechRate: 1.15,
      selectedDeviceId: '',
    }))
    window.sessionStorage.setItem('clinmesh.llm-api-key', 'sk-legacy-session-secret-3333')

    const result = purgeLegacyBrowserCredentials()
    expect(result.cleaned).toBe(true)

    expect(window.localStorage.getItem('clinmesh.llm-settings:v1')).not.toContain('sk-legacy-llm-secret-1111')
    expect(window.localStorage.getItem('clinmesh.llm-settings:v1')).not.toContain('apiKey')
    expect(window.localStorage.getItem('clinmesh.voice-settings:v1')).not.toContain('sk-legacy-voice-secret-2222')
    expect(window.localStorage.getItem('clinmesh.voice-settings:v1')).not.toContain('apiKey')
    expect(window.sessionStorage.getItem('clinmesh.llm-api-key')).toBeNull()

    expect(readLlmSettings().mockMode).toBe(true)
    expect(readVoiceSettings().workspace).toBe('ws-clinic')
    expect(readVoiceSettings().autoSpeakPatient).toBe(false)

    // Verify Zod-validated voice purge also invalidates in-memory cache and drops schema-invalid secret records
    expect(typeof purgeLegacyVoiceCredentialsFromStorage).toBe('function')
    window.localStorage.setItem('clinmesh.voice-settings:v1', JSON.stringify({
      apiKey: 'sk-corrupt-schema-voice-secret',
      speechRate: 99,
    }))
    const secondPurge = purgeLegacyBrowserCredentials()
    expect(secondPurge.cleaned).toBe(true)
    expect(window.localStorage.getItem('clinmesh.voice-settings:v1')).toBeNull()
    expect(readVoiceSettings().workspace).toBe('')
    expect(readVoiceSettings().speechRate).toBe(1)

    // Fail-closed capability matrix: undefined matrix must return false for all 8 deployment policy keys
    for (const key of DEPLOYMENT_POLICY_KEYS) {
      expect(isDeploymentPolicyAllowedInMatrix(undefined, key)).toBe(false)
    }
  })

  it('blocks browser SpeechRecognition and shows deployment-policy-closed indicators on Voice and Models settings when policies are closed', async () => {
    const startSpy = vi.fn()
    class MockSpeechRecognition {
      lang = ''
      continuous = false
      interimResults = false
      onstart = null
      onresult = null
      onerror = null
      onend = null
      start = startSpy
      stop = vi.fn()
      abort = vi.fn()
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      configurable: true,
      writable: true,
      value: MockSpeechRecognition,
    })

    // 1. Browser SpeechRecognition is blocked when cloud-and-browser-voice policy is closed
    render(<VoicePolicyHarness policyDisabled />)
    fireEvent.click(screen.getByTestId('start-web-speech-btn'))
    expect(startSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId('voice-capture-error').textContent).toContain('已被部署策略关闭')
    cleanup()

    // 2. ModelsSettingsPage & VoiceSettingsCard show policy-closed alerts/badges when policies are disabled
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(buildCapabilityMatrix({
          'external-llm': false,
          'cloud-and-browser-voice': false,
          'byok-model-keys': false,
          'local-cli-credentials': false,
        }))
      }
      if (url.includes('/api/settings/v1/credentials')) {
        return Response.json({
          llm: {
            'openai-compatible': { provider: 'openai-compatible', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
            anthropic: { provider: 'anthropic', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
            gemini: { provider: 'gemini', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
          },
          voice: { configured: false, keyPreview: null, workspace: null, updatedAt: null },
        })
      }
      if (url.includes('/api/voice/config')) {
        return Response.json({
          sttProvider: 'web-speech',
          ttsProvider: 'web-speech',
          sttAvailable: false,
          ttsAvailable: false,
          browserFallbackAllowed: false,
          ttsOptions: [],
          serverTokenConfigured: false,
          policyDisabled: true,
          defaultVoice: null,
          sampleRate: 16000,
          voices: [],
        })
      }
      if (url.includes('/api/agents/providers/status')) {
        return Response.json({ serverDefaultConfigured: false, activeProvider: null, defaultModel: null })
      }
      if (url.includes('/api/agents/providers/catalog')) {
        return Response.json({
          discoveryEnabled: false,
          localProviders: [],
          serverDefault: { serverDefaultConfigured: false, activeProvider: null, defaultModel: null },
        })
      }
      return Response.json({})
    }))

    renderWithQuery(<ModelsSettingsPage locale="zh-CN" />)
    expect(await screen.findByTestId('external-llm-policy-disabled-alert')).toBeTruthy()
    expect(await screen.findByTestId('byok-policy-disabled-badge')).toBeTruthy()
    expect(await screen.findByTestId('local-cli-policy-disabled-badge')).toBeTruthy()
    expect(await screen.findByTestId('voice-policy-disabled-alert')).toBeTruthy()
    expect(screen.getByTestId('voice-policy-disabled-badge').textContent).toContain('已被部署策略关闭')
    expect((screen.getByTestId('llm-save-credential-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('voice-save-credential-btn') as HTMLButtonElement).disabled).toBe(true)

    // Credential forms and buttons are hard-blacklisted from @ui-sdk/react agent snapshot and carry confirm markers
    expect(screen.getByTestId('llm-credential-form').hasAttribute('data-agent-hidden')).toBe(true)
    expect(screen.getByTestId('llm-save-credential-btn').hasAttribute('data-agent-hidden')).toBe(true)
    expect(screen.getByTestId('llm-save-credential-btn').hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.getByTestId('voice-credential-form').hasAttribute('data-agent-hidden')).toBe(true)
    expect(screen.getByTestId('voice-save-credential-btn').hasAttribute('data-agent-hidden')).toBe(true)
    expect(screen.getByTestId('voice-save-credential-btn').hasAttribute('data-agent-confirm')).toBe(true)
    const snapshot = createAgent().snapshot()
    expect(
      snapshot.some(entry => entry.label?.includes('加密保存到服务端') === true || entry.label?.includes('清除密钥') === true),
    ).toBe(false)
  })

  it('renders 8 deployment policy items and the extended capability matrix on the admin settings page and saves audited policy updates', async () => {
    let currentPolicy: DeploymentPolicy = {
      externalLlm: true,
      cloudAndBrowserVoice: true,
      remoteDistribution: true,
      localFileExport: true,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: false,
      byokModelKeys: true,
      localCliCredentials: true,
      externalAgentGrants: true,
    }
    const putPolicyCalls: Array<{ idempotencyKey: string | null; body: unknown }> = []
    const capabilityMatrix = {
      ...buildCapabilityMatrix(),
      referenceDataLevel: 'builtin-seed',
      guidelineVerificationLevel: 'anchor-fingerprint',
    } satisfies CapabilityMatrixResponse

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/his/v1/admin/deployment-policy') && init?.method === 'PUT') {
        const headers = new Headers(init.headers)
        const body = JSON.parse(String(init.body ?? '{}')) as Partial<DeploymentPolicy>
        putPolicyCalls.push({ idempotencyKey: headers.get('idempotency-key'), body })
        currentPolicy = { ...currentPolicy, ...body }
        return Response.json({
          requestId: 'req-1',
          auditId: 'aud-1',
          effects: [],
          warnings: [],
          data: {
            worldMode: 'sandbox',
            policy: currentPolicy,
            isCustom: true,
            updatedAt: '2026-12-08T02:00:00.000Z',
          },
        })
      }
      if (url.includes('/api/his/v1/admin/deployment-policy')) {
        return Response.json({
          worldMode: 'sandbox',
          policy: currentPolicy,
          isCustom: false,
          updatedAt: '2026-12-08T01:00:00.000Z',
        })
      }
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(capabilityMatrix)
      }
      if (url.includes('/api/assembly/v1/profile')) {
        return Response.json({
          activeModules: ['identity', 'hospital-catalog', 'data-governance', 'drg-cn', 'voice'],
          bootedModuleHostModules: ['identity', 'hospital-catalog', 'data-governance', 'drg-cn', 'voice'],
          desiredProfile: {
            schemaVersion: 2,
            worldMode: 'sandbox',
            capabilityScope: 'full-hospital',
            enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'drg-cn', 'voice'],
            paymentGatePolicy: 'required',
            capabilityBindings: Object.fromEntries(
              CAPABILITY_PORT_KEYS.map(key => [key, {
                provider: 'internal',
                accessLevel: 'full-internal',
                sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
              }]),
            ),
            deploymentPolicy: currentPolicy,
            activatedPacks: {},
            updatedAt: '2026-12-08T01:00:00.000Z',
          },
          capabilityMatrix: capabilityMatrix.items,
          deploymentPolicy: currentPolicy,
          plugins: capabilityMatrix.plugins,
          launchSignature: 'disabled',
          pendingRestart: false,
          diff: {
            hasChanges: false,
            requiresRestart: false,
            hotApplicableOnNewEpoch: false,
            addedModules: [],
            removedModules: [],
            packChanges: [],
          },
          availableModules: [
            { id: 'identity', layer: 1, tier: 'core', dependsOn: [], implementedInModuleHost: true, summary: '身份' },
            { id: 'drg-cn', layer: 4, tier: 'optional', dependsOn: ['identity'], implementedInModuleHost: true, summary: 'DRG' },
            { id: 'collaboration-canvas', layer: 4, tier: 'optional', dependsOn: ['identity'], implementedInModuleHost: true, installed: true, summary: '协作画布' },
          ],
        })
      }
      if (url.includes('/api/data/v1/packs')) {
        return Response.json({ installed: [], active: [], workspaceDeclarative: [] })
      }
      if (url.includes('/api/data/v1/catalog/assets')) {
        return Response.json({ items: [], total: 0 })
      }
      if (url.includes('/api/sim/v1/scenarios/current')) {
        return Response.json({
          workspaceId: 'workspace-demo',
          workspaceName: '演示医院',
          epoch: 'epoch-1',
          scenarioId: 'candidate-fever-outpatient-v3',
          scenarioRunId: 'run-1',
          status: 'active',
        })
      }
      return Response.json({})
    }))

    const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    renderWithQuery(<ModulesAndPacksSettingsPage locale="zh-CN" session={adminSession} />)

    // All 8 deployment policy items render
    for (const key of DEPLOYMENT_POLICY_KEYS) {
      expect(await screen.findByTestId(`deployment-policy-row-${key}`)).toBeTruthy()
    }

    // Extended capability matrix renders all 8 dynamic plugins, syncStatus badges, and launchSignature
    expect(await screen.findByTestId('capability-matrix-section')).toBeTruthy()
    expect(screen.getByText('参考目录：内置种子')).toBeTruthy()
    expect(screen.getByText('指南核验：锚点指纹核验')).toBeTruthy()
    expect(screen.getByTestId('capability-plugin-drg-cn').textContent).toContain('drg-cn')
    expect(screen.getByTestId('capability-plugin-remote-distribution').textContent).toContain('remote-distribution')
    expect(screen.getByTestId('capability-plugin-collaboration-canvas').textContent).toContain('collaboration-canvas')
    expect(screen.getByTestId('capability-plugin-imaging-viewer').textContent).toContain('imaging-viewer')
    expect(screen.getByTestId('capability-plugin-lakehouse').textContent).toContain('lakehouse')
    expect(screen.getByTestId('capability-launch-signature-badge').textContent).toContain('disabled')
    expect(screen.getByTestId('capability-matrix-ports').textContent).toContain('同步正常')
    expect(screen.getByTestId('capability-matrix-ports').textContent).toContain('同步中断')

    // When pluginWriteBusinessDb is false, collaboration-canvas toggle is locked with policy-closed badge & hint
    const canvasPolicyBadge = await screen.findByTestId('module-policy-blocked-badge-collaboration-canvas')
    expect(canvasPolicyBadge.textContent).toContain('已被部署策略关闭')
    const canvasSwitch = screen.getByTestId('module-switch-collaboration-canvas') as HTMLButtonElement
    expect(canvasSwitch.getAttribute('aria-disabled') === 'true' || canvasSwitch.disabled).toBe(true)

    // All 10 contract system roles (including cashier, registrar, triage-nurse) render in export allowlist UI
    for (const roleCode of roleCodeSchema.options) {
      expect(screen.getByTestId(`deployment-policy-export-role-${roleCode}`)).toBeTruthy()
    }

    // Toggle external-llm OFF, add doctor + cashier role export overrides, and save via audited PUT
    fireEvent.click(screen.getByTestId('deployment-policy-switch-external-llm'))
    fireEvent.click(screen.getByTestId('deployment-policy-export-role-outpatient-doctor'))
    fireEvent.click(screen.getByTestId('deployment-policy-export-role-cashier'))
    const saveBtn = screen.getByTestId('save-deployment-policy-btn')
    expect(saveBtn.getAttribute('data-agent-confirm')).toBeTruthy()
    fireEvent.click(saveBtn)

    await waitFor(() => expect(putPolicyCalls).toHaveLength(1))
    expect(putPolicyCalls[0]!.idempotencyKey).toBeTruthy()
    expect(putPolicyCalls[0]!.body).toMatchObject({
      externalLlm: false,
      localFileExportAllowedRoles: ['outpatient-doctor', 'cashier'],
    })
    expect(await screen.findByTestId('deployment-policy-save-notice')).toBeTruthy()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['voice-config'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['llm-provider-status'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['llm-provider-catalog'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['open-artifact-status'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['settings', 'credentials'] })
  })

  it('parses wrapped server responses when saving and deleting LLM credentials', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/settings/v1/credentials/llm') && init?.method === 'PUT') {
        return Response.json({
          credential: {
            provider: 'openai-compatible',
            configured: true,
            keyPreview: '****9999',
            baseUrl: 'https://llm.example.invalid/v1',
            updatedAt: '2026-12-08T03:00:00.000Z',
          },
        })
      }
      if (url.includes('/api/settings/v1/credentials/llm/openai-compatible') && init?.method === 'DELETE') {
        return Response.json({
          deleted: true,
          provider: 'openai-compatible',
        })
      }
      return Response.json({}, { status: 404 })
    }))

    const saved = await saveLlmCredential({
      provider: 'openai-compatible',
      apiKey: 'sk-test-wrapped-9999',
      baseUrl: 'https://llm.example.invalid/v1',
    })
    expect(saved.configured).toBe(true)
    expect(saved.keyPreview).toBe('****9999')

    const deleted = await deleteLlmCredential('openai-compatible')
    expect(deleted).toEqual({ deleted: true, provider: 'openai-compatible' })
  })

  it('tears down active Web Speech capture and playback immediately when policyDisabled flips to true and blocks onend restart', async () => {
    let starts = 0
    let aborts = 0
    const captured: { onEnd: (() => void) | null } = { onEnd: null }
    class FakeRecognition {
      lang = ''
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: (() => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      start() {
        starts += 1
        captured.onEnd = this.onend
        this.onstart?.()
      }
      stop() {}
      abort() {
        aborts += 1
      }
    }
    const cancelSpy = vi.fn()
    const speakSpy = vi.fn()
    class FakeUtterance {
      lang = ''
      rate = 1
      onend: (() => void) | null = null
      onerror: ((event: { error?: string }) => void) | null = null
      constructor(public readonly text: string) {}
    }
    vi.stubGlobal('SpeechRecognition', FakeRecognition)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('speechSynthesis', { speak: speakSpy, cancel: cancelSpy })

    const view = render(<VoicePolicyHarness policyDisabled={false} />)
    fireEvent.click(screen.getByTestId('start-web-speech-btn'))
    expect(starts).toBe(1)
    expect(screen.getByTestId('voice-capture-status').textContent).toBe('listening')

    fireEvent.click(screen.getByTestId('start-web-tts-btn'))
    expect(speakSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('voice-playback-speaking').textContent).toBe('yes')

    // Revoke policy while continuous recognition and playback are active
    const savedOnEnd = captured.onEnd
    view.rerender(<VoicePolicyHarness policyDisabled={true} />)

    await waitFor(() => {
      expect(aborts).toBe(1)
      expect(screen.getByTestId('voice-capture-status').textContent).toBe('idle')
      expect(screen.getByTestId('voice-playback-speaking').textContent).toBe('no')
    })
    expect(cancelSpy).toHaveBeenCalled()

    // Even if a stale onend fires asynchronously, recognition MUST NOT restart
    expect(savedOnEnd).not.toBeNull()
    savedOnEnd?.()
    expect(starts).toBe(1)
  })

  it('renders live launchSignature modes (asymmetric and hmac-degraded) from /api/assembly/v1/capabilities', async () => {
    for (const mode of ['asymmetric', 'hmac-degraded'] as const) {
      cleanup()
      const matrix = buildCapabilityMatrix({}, mode)
      const currentPolicy: DeploymentPolicy = {
        externalLlm: true,
        cloudAndBrowserVoice: true,
        remoteDistribution: true,
        localFileExport: true,
        localFileExportAllowedRoles: ['administrator'],
        pluginWriteBusinessDb: true,
        byokModelKeys: true,
        localCliCredentials: true,
        externalAgentGrants: true,
      }
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/assembly/v1/capabilities')) {
          return Response.json(matrix)
        }
        if (url.includes('/api/his/v1/admin/deployment-policy')) {
          return Response.json({ worldMode: 'sandbox', policy: currentPolicy, isCustom: false, updatedAt: '2026-12-08T01:00:00.000Z' })
        }
        if (url.includes('/api/assembly/v1/profile')) {
          return Response.json({
            activeModules: ['identity'],
            bootedModuleHostModules: ['identity'],
            desiredProfile: {
              schemaVersion: 2,
              worldMode: 'sandbox',
              capabilityScope: 'full-hospital',
              enabledModules: ['identity'],
              capabilityBindings: Object.fromEntries(
                CAPABILITY_PORT_KEYS.map(key => [key, {
                  provider: 'internal',
                  accessLevel: 'full-internal',
                  sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
                }]),
              ),
              deploymentPolicy: currentPolicy,
              activatedPacks: {},
              updatedAt: '2026-12-08T01:00:00.000Z',
            },
            capabilityMatrix: matrix.items,
            deploymentPolicy: currentPolicy,
            plugins: matrix.plugins,
            launchSignature: mode,
            pendingRestart: false,
            diff: {
              hasChanges: false,
              requiresRestart: false,
              hotApplicableOnNewEpoch: false,
              addedModules: [],
              removedModules: [],
              packChanges: [],
            },
            availableModules: [
              { id: 'identity', layer: 1, tier: 'core', dependsOn: [], implementedInModuleHost: true, summary: '身份' },
            ],
          })
        }
        if (url.includes('/api/data/v1/packs')) return Response.json({ installed: [], active: [], workspaceDeclarative: [] })
        if (url.includes('/api/data/v1/catalog/assets')) return Response.json({ items: [], total: 0 })
        if (url.includes('/api/sim/v1/scenarios/current')) {
          return Response.json({
            workspaceId: 'workspace-demo',
            workspaceName: '演示医院',
            epoch: 'epoch-1',
            scenarioId: 'candidate-fever-outpatient-v3',
            scenarioRunId: 'run-1',
            status: 'active',
          })
        }
        return Response.json({})
      }))

      renderWithQuery(<ModulesAndPacksSettingsPage locale="zh-CN" session={adminSession} />)
      await waitFor(() => {
        expect(screen.getByTestId('capability-launch-signature-badge').textContent).toContain(mode)
      })
    }
  })
})
