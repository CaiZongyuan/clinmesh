// @vitest-environment jsdom

import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runtimeBootedModulesQueryKey } from '../../shell/api-client.ts'
import { dataGovernanceQueryKeys } from './api.ts'
import { ModulesAndPacksSettingsPage } from './modules-and-packs-settings-page.tsx'
import {
  CAPABILITY_PORT_KEYS,
  type AssemblyProfileView,
  type CapabilityBindings,
  type CapabilityMatrixItem,
  type CatalogAssetRecord,
  type PackListView,
} from './schemas.ts'

function makeSession(roleCode: SessionContext['actor']['roleCode'] = 'administrator'): SessionContext {
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-1',
      locationId: 'location-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: `practitioner-${roleCode}`,
      practitionerRoleId: `practitioner-role-${roleCode}`,
      roleCode,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [{
      code: roleCode,
      id: `practitioner-role-${roleCode}`,
      locationId: 'location-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: `practitioner-${roleCode}`,
      practitionerName: roleCode === 'administrator' ? '合成管理员' : '合成门诊医生',
    }],
    user: {
      email: `${roleCode}@demo.clinmesh.local`,
      id: `user-${roleCode}`,
      name: roleCode === 'administrator' ? '合成管理员' : '合成门诊医生',
    },
  }
}

const CANONICAL_MODULES: AssemblyProfileView['availableModules'] = [
  { id: 'identity', layer: 1, tier: 'core', dependsOn: [], implementedInModuleHost: true, summary: 'Identity core' },
  { id: 'hospital-catalog', layer: 1, tier: 'core', dependsOn: ['identity'], implementedInModuleHost: true, summary: 'Hospital catalog core' },
  { id: 'data-governance', layer: 1, tier: 'core', dependsOn: ['identity', 'hospital-catalog'], implementedInModuleHost: true, summary: 'Data governance core' },
  { id: 'billing', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog'], implementedInModuleHost: true, summary: 'Billing domain' },
  { id: 'clinical-evidence', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog'], implementedInModuleHost: true, summary: 'Clinical evidence domain' },
  { id: 'cds', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'clinical-evidence'], implementedInModuleHost: true, summary: 'CDS domain' },
  { id: 'diagnostics', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'billing'], implementedInModuleHost: true, summary: 'Diagnostics domain' },
  { id: 'pharmacy', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics'], implementedInModuleHost: true, summary: 'Pharmacy domain' },
  { id: 'outpatient', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing'], implementedInModuleHost: true, summary: 'Outpatient domain' },
  { id: 'inpatient', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing', 'outpatient'], implementedInModuleHost: true, summary: 'Inpatient domain' },
  { id: 'case-simulation', layer: 3, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'data-governance', 'diagnostics', 'pharmacy', 'outpatient', 'inpatient'], implementedInModuleHost: true, summary: 'Case simulation domain' },
  { id: 'agent-runtime', layer: 4, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'outpatient', 'inpatient', 'case-simulation'], implementedInModuleHost: true, summary: 'Agent runtime domain' },
  { id: 'drg-cn', layer: 2, tier: 'optional', dependsOn: ['hospital-catalog', 'billing'], implementedInModuleHost: true, summary: 'CHS-DRG 3.0 optional' },
  { id: 'voice', layer: 4, tier: 'optional', dependsOn: ['identity', 'agent-runtime'], implementedInModuleHost: true, summary: 'Voice optional' },
  { id: 'fhir-interop', layer: 4, tier: 'optional', dependsOn: ['identity', 'hospital-catalog'], implementedInModuleHost: true, summary: 'FHIR R5 optional' },
  { id: 'lakehouse', layer: 4, tier: 'optional', dependsOn: ['data-governance'], implementedInModuleHost: true, summary: 'Lakehouse optional' },
  { id: 'agent-mirage', layer: 4, tier: 'optional', dependsOn: ['data-governance', 'agent-runtime'], implementedInModuleHost: false, summary: 'Mirage optional' },
]

const DEFAULT_ACTIVE_MODULES: AssemblyProfileView['activeModules'] = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'billing',
  'clinical-evidence',
  'cds',
  'diagnostics',
  'pharmacy',
  'outpatient',
  'inpatient',
  'case-simulation',
  'agent-runtime',
  'drg-cn',
  'voice',
  'fhir-interop',
]

const DEFAULT_CAPABILITY_BINDINGS: CapabilityBindings = Object.fromEntries(
  CAPABILITY_PORT_KEYS.map(portKey => [
    portKey,
    {
      provider: 'internal' as const,
      accessLevel: 'full-internal' as const,
      sourceLabelZh: 'ClinMesh 内置模块',
    },
  ]),
)

const DEFAULT_CAPABILITY_MATRIX: CapabilityMatrixItem[] = CAPABILITY_PORT_KEYS.map(portKey => ({
  portKey,
  provider: 'internal' as const,
  accessLevel: 'full-internal' as const,
  readOnly: false,
  sourceLabelZh: 'ClinMesh 内置模块',
}))

function buildAssemblyProfile(overrides: Partial<AssemblyProfileView> = {}): AssemblyProfileView {
  const activeModules = overrides.activeModules ?? DEFAULT_ACTIVE_MODULES
  const desiredEnabled = overrides.desiredProfile?.enabledModules ?? activeModules
  const activeSet = new Set(activeModules)
  const desiredSet = new Set(desiredEnabled)
  const addedModules = desiredEnabled.filter(id => !activeSet.has(id)).toSorted()
  const removedModules = activeModules.filter(id => !desiredSet.has(id)).toSorted()
  const requiresRestart = addedModules.length > 0 || removedModules.length > 0

  return {
    activeModules,
    bootedModuleHostModules: activeModules,
    desiredProfile: {
      schemaVersion: 2,
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: desiredEnabled,
      paymentGatePolicy: 'required',
      capabilityBindings: DEFAULT_CAPABILITY_BINDINGS,
      activatedPacks: { hospitalConfig: 'cn-renhe-general@2026-12-01.r1' },
      lastKnownGood: {
        enabledModules: activeModules,
        verifiedAt: '2026-12-02T02:00:00.000Z',
      },
      updatedAt: '2026-12-02T02:00:00.000Z',
      ...overrides.desiredProfile,
    },
    capabilityMatrix: overrides.capabilityMatrix ?? DEFAULT_CAPABILITY_MATRIX,
    pendingRestart: overrides.pendingRestart ?? requiresRestart,
    restartRequired: overrides.restartRequired ?? requiresRestart,
    diff: overrides.diff ?? {
      hasChanges: requiresRestart,
      requiresRestart,
      hotApplicableOnNewEpoch: false,
      addedModules,
      removedModules,
      packChanges: [],
    },
    safeMode: overrides.safeMode ?? false,
    ...(overrides.safeModeReason === undefined ? {} : { safeModeReason: overrides.safeModeReason }),
    failedModules: overrides.failedModules ?? [],
    lastKnownGoodModules: overrides.lastKnownGoodModules ?? activeModules,
    supervisedRestartAvailable: overrides.supervisedRestartAvailable ?? false,
    ...(overrides.lastBootRollback === undefined ? {} : { lastBootRollback: overrides.lastBootRollback }),
    availableModules: CANONICAL_MODULES,
  }
}

const SAMPLE_PACKS: PackListView = {
  installed: [],
  active: [
    {
      activationId: 1,
      scope: 'workspace:workspace-demo',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      status: 'active',
      previousVersion: '2026-11-01.r1',
      activatedBy: 'system-boot',
      activatedAt: '2026-12-02T00:00:00.000Z',
    },
    {
      activationId: 2,
      scope: 'epoch:workspace-demo:epoch-1',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      status: 'active',
      activatedBy: 'system-boot',
      activatedAt: '2026-12-02T00:00:00.000Z',
    },
  ],
  workspaceDeclarative: [
    {
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      packKind: 'hospital-config-pack',
      contentHash: 'a'.repeat(64),
    },
  ],
}

const SAMPLE_ASSETS: CatalogAssetRecord[] = [
  {
    assetId: 'cn-renhe-general',
    version: '2026-12-01.r1',
    registeredAt: '2026-12-02T00:00:00.000Z',
    manifest: {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'cn-renhe-general',
      version: '2026-12-01.r1',
      category: 'hospital',
      packKind: 'hospital-config-pack',
      title: 'ClinMesh 临床仿真医院配置包',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh', sourceId: 'cn-renhe-general' },
      license: { id: 'MIT', redistribution: true },
      storage: { format: 'clinmesh.hospital-pack.v1', uri: 'data/hospital-packs/cn-renhe-general/pack.json' },
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  },
]

const SAMPLE_SCENARIO = {
  clinicalReview: null,
  epoch: 'epoch-1',
  initialStateHash: 'hash-epoch-1',
  kind: 'candidate' as const,
  scenarioId: 'candidate-fever-outpatient-v3',
  scenarioRunId: 'scenario-run-1',
  seed: 42,
  status: 'active' as const,
  virtualTime: '2026-08-24T09:00:00+08:00',
  workspaceId: 'workspace-demo',
}

function renderPage(props: {
  session?: SessionContext
  healthPollIntervalMs?: number
  healthPollTimeoutMs?: number
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ModulesAndPacksSettingsPage
        healthPollIntervalMs={props.healthPollIntervalMs ?? 15}
        healthPollTimeoutMs={props.healthPollTimeoutMs ?? 2_000}
        locale="zh-CN"
        session={props.session ?? makeSession('administrator')}
      />
    </QueryClientProvider>,
  )
}

describe('ModulesAndPacksSettingsPage', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows a clean administrator role notice without calling admin endpoints for non-admin roles', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    renderPage({ session: makeSession('outpatient-doctor') })

    expect(screen.getByText('需要管理员权限')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('locks core and required domain modules, keeps topology chips interactive, saves optional toggles & clears manual restart banner on revert', async () => {
    let serverProfile = buildAssemblyProfile()
    const putPayloads: unknown[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/profile' && (!init?.method || init.method === 'GET')) {
        return Response.json(serverProfile)
      }
      if (url.pathname === '/api/assembly/v1/profile' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { enabledModules: AssemblyProfileView['activeModules'] }
        putPayloads.push(body)
        serverProfile = buildAssemblyProfile({
          desiredProfile: {
            ...serverProfile.desiredProfile,
            enabledModules: body.enabledModules,
          },
        })
        return Response.json({
          requiresRestart: serverProfile.diff.requiresRestart,
          hotApplicableOnNewEpoch: false,
          diff: serverProfile.diff,
          profile: serverProfile.desiredProfile,
        })
      }
      if (url.pathname === '/api/assembly/v1/restart' && init?.method === 'POST') {
        return Response.json({
          accepted: false,
          mode: 'manual',
          command: 'pnpm dev:server',
        })
      }
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: SAMPLE_ASSETS, total: SAMPLE_ASSETS.length })
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup()
    renderPage()

    // Core modules are locked ON with "核心必选" badge
    const identitySwitch = await screen.findByTestId('module-switch-identity')
    expect(identitySwitch.getAttribute('aria-checked')).toBe('true')
    expect(identitySwitch.hasAttribute('disabled') || identitySwitch.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(screen.getByTestId('module-lock-badge-identity').textContent).toContain('核心必选')

    // Required domain modules (`billing`) are locked ON with "标准运行域" badge while topology chips stay interactive
    const billingSwitch = screen.getByTestId('module-switch-billing')
    expect(billingSwitch.getAttribute('aria-checked')).toBe('true')
    expect(billingSwitch.hasAttribute('disabled') || billingSwitch.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(screen.getByTestId('module-lock-badge-billing').textContent).toContain('标准运行域')

    // Unimplemented preview optional modules (`agent-mirage`) are locked OFF until wired into ModuleHost
    const mirageSwitch = screen.getByTestId('module-switch-agent-mirage')
    expect(mirageSwitch.getAttribute('aria-checked')).toBe('false')
    expect(mirageSwitch.hasAttribute('disabled') || mirageSwitch.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(screen.getByTestId('module-lock-badge-agent-mirage').textContent).toContain('暂未接入运行时')

    const billingRow = screen.getByTestId('module-row-billing')
    const inpatientChip = within(billingRow).getByRole('button', { name: '高亮下游模块 inpatient' })
    await user.click(inpatientChip)
    expect(await screen.findByRole('button', { name: '清除拓扑高亮：inpatient' })).toBeTruthy()
    expect(putPayloads).toHaveLength(0)

    // Toggle optional `lakehouse` ON and `drg-cn` OFF, then save profile
    const lakehouseSwitch = screen.getByTestId('module-switch-lakehouse')
    const drgSwitch = screen.getByTestId('module-switch-drg-cn')
    expect(lakehouseSwitch.getAttribute('aria-checked')).toBe('false')
    expect(drgSwitch.getAttribute('aria-checked')).toBe('true')
    await user.click(lakehouseSwitch)
    await user.click(drgSwitch)
    expect(lakehouseSwitch.getAttribute('aria-checked')).toBe('true')
    expect(drgSwitch.getAttribute('aria-checked')).toBe('false')

    await user.click(screen.getByTestId('save-assembly-profile-btn'))

    await waitFor(() => expect(putPayloads).toHaveLength(1))
    expect((putPayloads[0] as { enabledModules: string[] }).enabledModules).toContain('lakehouse')
    expect((putPayloads[0] as { enabledModules: string[] }).enabledModules).not.toContain('drg-cn')

    // Pending restart banner displays diff and safe restart button carries data-agent-confirm
    const restartBanner = await screen.findByTestId('pending-restart-banner')
    expect(restartBanner.textContent).toContain('已保存，待重启生效')
    expect(restartBanner.textContent).toContain('+lakehouse')
    expect(restartBanner.textContent).toContain('-drg-cn')

    const restartBtn = screen.getByTestId('safe-restart-server-btn')
    expect(restartBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(restartBtn)

    const manualBox = await screen.findByTestId('manual-restart-instructions')
    expect(manualBox.textContent).toContain('pnpm dev:server')

    // Transition (b): revert both optional toggles back to booted state and save -> pending/manual restart banner disappears completely
    await user.click(lakehouseSwitch)
    await user.click(drgSwitch)
    await user.click(screen.getByTestId('save-assembly-profile-btn'))

    await waitFor(() => expect(putPayloads).toHaveLength(2))
    await waitFor(() => {
      expect(screen.queryByTestId('pending-restart-banner')).toBeNull()
    })
  })

  it('blocks disabling an optional module when another enabled optional module depends on it', async () => {
    const modulesWithOptionalChain: AssemblyProfileView['availableModules'] = CANONICAL_MODULES.map(entry => (
      entry.id === 'agent-mirage'
        ? { ...entry, implementedInModuleHost: true, dependsOn: ['data-governance', 'agent-runtime', 'lakehouse'] }
        : entry
    ))
    const activeWithChain: AssemblyProfileView['activeModules'] = [
      ...DEFAULT_ACTIVE_MODULES,
      'lakehouse',
      'agent-mirage',
    ]
    const profileWithChain: AssemblyProfileView = {
      ...buildAssemblyProfile({ activeModules: activeWithChain }),
      availableModules: modulesWithOptionalChain,
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/profile') return Response.json(profileWithChain)
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: SAMPLE_ASSETS, total: SAMPLE_ASSETS.length })
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup()
    renderPage()

    const lakehouseSwitch = await screen.findByTestId('module-switch-lakehouse')
    expect(lakehouseSwitch.getAttribute('aria-checked')).toBe('true')
    await user.click(lakehouseSwitch)

    const blockAlert = await screen.findByTestId('module-dependency-block-alert')
    expect(blockAlert.textContent).toContain('lakehouse')
    expect(blockAlert.textContent).toContain('agent-mirage')
    expect(lakehouseSwitch.getAttribute('aria-checked')).toBe('true')
  })

  it('renders Safe-Mode Rollback diagnostics banner, runs supervised safe restart health polling, and resets restart banner back to warning on subsequent save', async () => {
    let healthChecks = 0
    let restarted = false
    let desiredModules: AssemblyProfileView['activeModules'] = [...DEFAULT_ACTIVE_MODULES, 'lakehouse']

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/profile' && (!init?.method || init.method === 'GET')) {
        return Response.json(buildAssemblyProfile({
          desiredProfile: {
            schemaVersion: 2,
            worldMode: 'sandbox',
            capabilityScope: 'full-hospital',
            enabledModules: desiredModules,
            paymentGatePolicy: 'required',
            capabilityBindings: DEFAULT_CAPABILITY_BINDINGS,
            activatedPacks: { hospitalConfig: 'cn-renhe-general@2026-12-01.r1' },
            updatedAt: '2026-12-02T02:00:00.000Z',
          },
          activeModules: restarted ? [...DEFAULT_ACTIVE_MODULES, 'lakehouse'] : DEFAULT_ACTIVE_MODULES,
          safeMode: !restarted,
          safeModeReason: !restarted ? 'DuckDB binding load failed' : undefined,
          failedModules: !restarted ? ['lakehouse'] : [],
          lastBootRollback: !restarted
            ? {
                failedModuleId: 'lakehouse',
                reason: 'DuckDB binding load failed',
                rolledBackAt: '2026-12-02T01:55:00.000Z',
                attemptedModules: [...DEFAULT_ACTIVE_MODULES, 'lakehouse'],
              }
            : undefined,
          supervisedRestartAvailable: true,
        }))
      }
      if (url.pathname === '/api/assembly/v1/profile' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { enabledModules: AssemblyProfileView['activeModules'] }
        desiredModules = body.enabledModules
        const activeNow: AssemblyProfileView['activeModules'] = restarted
          ? [...DEFAULT_ACTIVE_MODULES, 'lakehouse']
          : DEFAULT_ACTIVE_MODULES
        const nextView = buildAssemblyProfile({
          activeModules: activeNow,
          desiredProfile: {
            schemaVersion: 2,
            worldMode: 'sandbox',
            capabilityScope: 'full-hospital',
            enabledModules: desiredModules,
            paymentGatePolicy: 'required',
            capabilityBindings: DEFAULT_CAPABILITY_BINDINGS,
            activatedPacks: { hospitalConfig: 'cn-renhe-general@2026-12-01.r1' },
            updatedAt: '2026-12-02T02:05:00.000Z',
          },
          supervisedRestartAvailable: true,
        })
        return Response.json({
          requiresRestart: nextView.diff.requiresRestart,
          hotApplicableOnNewEpoch: false,
          diff: nextView.diff,
          profile: nextView.desiredProfile,
        })
      }
      if (url.pathname === '/api/assembly/v1/restart' && init?.method === 'POST') {
        return Response.json({ accepted: true, mode: 'supervised' })
      }
      if (url.pathname === '/api/health') {
        healthChecks += 1
        if (healthChecks === 1) {
          throw new TypeError('Connection refused while restarting')
        }
        restarted = true
        return Response.json({ service: 'clinmesh-server', status: 'ok', fhirVersion: '5.0.0' })
      }
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: SAMPLE_ASSETS, total: SAMPLE_ASSETS.length })
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    const user = userEvent.setup()
    renderPage({ healthPollIntervalMs: 10, healthPollTimeoutMs: 2_000 })

    // Safe-Mode Rollback diagnostics banner renders failed module & diagnostic reason
    const safeModeBanner = await screen.findByTestId('safe-mode-diagnostics-banner')
    expect(safeModeBanner.textContent).toContain('lakehouse')
    expect(safeModeBanner.textContent).toContain('DuckDB binding load failed')

    // Trigger supervised restart -> polls /api/health until recovered & invalidates assembly/booted-modules/capabilities queries
    await user.click(screen.getByTestId('safe-restart-server-btn'))

    await waitFor(() => {
      expect(screen.getByText('服务已安全重启并恢复就绪')).toBeTruthy()
    })
    expect(healthChecks).toBeGreaterThanOrEqual(2)
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: runtimeBootedModulesQueryKey })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: dataGovernanceQueryKeys.capabilities })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: dataGovernanceQueryKeys.assemblyProfile })

    // Transition (a): save a second optional module change (`voice` OFF) -> banner transitions back to warning "已保存，待重启生效"
    const voiceSwitch = screen.getByTestId('module-switch-voice')
    await user.click(voiceSwitch)
    await user.click(screen.getByTestId('save-assembly-profile-btn'))

    const nextBanner = await screen.findByTestId('pending-restart-banner')
    await waitFor(() => {
      expect(nextBanner.textContent).toContain('已保存，待重启生效')
      expect(nextBanner.textContent).toContain('-voice')
    })
    expect(nextBanner.textContent).not.toContain('服务已安全重启并恢复就绪')
  })

  it('verifies Data Packs SHA-256, rolls back active pack, and switches + hot-starts a new Epoch without restarting server', async () => {
    const calls: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname === '/api/assembly/v1/profile') return Response.json(buildAssemblyProfile())
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: SAMPLE_ASSETS, total: SAMPLE_ASSETS.length })
      if (url.pathname === '/api/data/v1/packs/verify') {
        return Response.json({
          packId: 'cn-renhe-general',
          version: '2026-12-01.r1',
          valid: true,
          verifiedPayloadFiles: 3,
          verifiedMediaBlobs: 0,
          errors: [],
        })
      }
      if (url.pathname === '/api/data/v1/packs/switch') {
        return Response.json({
          activated: SAMPLE_PACKS.active[0],
          supersededPacks: [],
          effectiveFor: 'next-epoch',
        })
      }
      if (url.pathname === '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset') {
        return Response.json({
          auditId: 'audit-1',
          data: { ...SAMPLE_SCENARIO, epoch: 'epoch-2' },
          effects: [],
          requestId: 'req-1',
          warnings: [],
        })
      }
      if (url.pathname === '/api/data/v1/packs/rollback') {
        return Response.json({
          activation: {
            ...SAMPLE_PACKS.active[0],
            version: '2026-11-01.r1',
          },
          effectiveFor: 'next-epoch',
        })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup()
    renderPage()

    // All 6 layered pack classes are rendered
    for (const kind of [
      'hospital-config-pack',
      'reference-package',
      'knowledge-package',
      'case-pack',
      'dataset-package',
      'environment-bundle',
    ]) {
      expect(await screen.findByTestId(`pack-group-${kind}`)).toBeTruthy()
    }

    // Verify SHA-256
    const packRow = screen.getByTestId('pack-entry-cn-renhe-general-2026-12-01.r1')
    await user.click(within(packRow).getByRole('button', { name: '校验 cn-renhe-general@2026-12-01.r1' }))
    const verifyResult = await screen.findByTestId('verify-result-cn-renhe-general-2026-12-01.r1')
    expect(verifyResult.textContent).toContain('SHA-256 校验通过')
    expect(verifyResult.textContent).toContain('3 文件')

    // Apply & Start New Epoch carries data-agent-confirm and triggers switch + reset
    const applyBtn = within(packRow).getByRole('button', { name: '应用 cn-renhe-general@2026-12-01.r1 并开启新 Epoch' })
    expect(applyBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(applyBtn)

    const confirmDialog = await screen.findByRole('alertdialog')
    const confirmApplyBtn = within(confirmDialog).getByRole('button', { name: '确认应用并开启新 Epoch' })
    expect(confirmApplyBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(confirmApplyBtn)

    const notice = await screen.findByTestId('pack-action-notice')
    expect(notice.textContent).toContain('epoch-2')
    expect(calls).toContain('POST /api/data/v1/packs/switch')
    expect(calls).toContain('POST /api/sim/v1/scenario-runs/scenario-run-1/actions/reset')
    expect(calls).not.toContain('POST /api/assembly/v1/restart')

    // Rollback button triggers rollback endpoint after confirmation
    await user.click(within(packRow).getByRole('button', { name: '回滚 cn-renhe-general 至上一版本' }))
    const rollbackDialog = await screen.findByRole('alertdialog')
    await user.click(within(rollbackDialog).getByRole('button', { name: '确认回滚' }))

    await waitFor(() => {
      expect(calls).toContain('POST /api/data/v1/packs/rollback')
    })
  })

  it('displays structured hover guides with concrete examples for modules, pack classes, unbound status, and apply actions', async () => {
    const assetsWithCatalogDataset: CatalogAssetRecord[] = [
      ...SAMPLE_ASSETS,
      {
        assetId: 'clinmesh-imaging-lidc',
        version: '2026-10-01',
        registeredAt: '2026-12-02T00:00:00.000Z',
        manifest: {
          schemaVersion: 'clinmesh.asset.v1',
          id: 'clinmesh-imaging-lidc',
          version: '2026-10-01',
          category: 'multimodal',
          packKind: 'dataset-package',
          title: 'LIDC-IDRI 放射影像清单',
          classification: 'public-deidentified',
          origin: 'open-dataset',
          source: { publisher: 'TCIA', sourceId: 'lidc-idri' },
          license: { id: 'CC-BY-3.0', redistribution: true },
          deidentification: {
            attestedBy: 'TCIA De-identification Pipeline',
            attestedAt: '2026-10-01T00:00:00.000Z',
            method: 'DICOM Basic Application Level Confidentiality Profile',
            noDirectIdentifiers: true,
          },
          storage: { format: 'clinmesh.manifest.v1', uri: 'data/imaging/manifest.json' },
          createdAt: '2026-10-01T00:00:00.000Z',
        },
      },
    ]

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/profile') return Response.json(buildAssemblyProfile())
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') {
        return Response.json({ items: assetsWithCatalogDataset, total: assetsWithCatalogDataset.length })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup()
    renderPage()

    // 1. Hover over module title (lakehouse) -> displays Clinical Research / DuckLake tables & admin usage guide
    const lakehouseHelp = await screen.findByTestId('module-help-lakehouse')
    await user.hover(lakehouseHelp)
    expect(await screen.findByText('临床科研（含 DuckLake 湖仓 · L4 Optional · 默认关闭）')).toBeTruthy()
    expect(screen.getByText(/patient_demographics \/ clinical_encounters/)).toBeTruthy()
    await user.unhover(lakehouseHelp)

    // 2. Hover over pack class heading (case-pack) -> displays Golden Case explanation & payload example
    const casePackHelp = screen.getByTestId('pack-kind-help-case-pack')
    await user.hover(casePackHelp)
    expect(await screen.findByText('临床病例包（Golden Case）是什么？')).toBeTruthy()
    expect(screen.getByText(/payload\/case-pack\.json/)).toBeTruthy()
    await user.unhover(casePackHelp)

    // 3. Hover over "工作区未绑定" badge -> explains unbound state & how to bind
    const unboundHelp = screen.getByTestId('pack-unbound-help-dataset-package')
    await user.hover(unboundHelp)
    expect(await screen.findByText('「工作区未绑定」是什么意思？')).toBeTruthy()
    expect(screen.getByText(/对于「科研数据包」和「环境组合包」/)).toBeTruthy()
    await user.unhover(unboundHelp)

    // 4. Hover over enabled "应用并开启新 Epoch" button -> explains 2-step hot apply & Epoch impact
    const enabledApplyHelp = screen.getByTestId('pack-apply-help-cn-renhe-general-2026-12-01.r1')
    await user.hover(enabledApplyHelp)
    expect(await screen.findByText('「应用并开启新 Epoch」会做什么？')).toBeTruthy()
    expect(screen.getByText(/1\. 无需重启服务端，秒级生效/)).toBeTruthy()
    await user.unhover(enabledApplyHelp)

    // 5. Hover over disabled "应用并开启新 Epoch" wrapper on catalog-only entry -> explains why disabled & how to install
    const disabledApplyHelp = screen.getByTestId('pack-apply-help-clinmesh-imaging-lidc-2026-10-01')
    await user.hover(disabledApplyHelp)
    expect(await screen.findByText('为何「应用并开启新 Epoch」当前不可点？')).toBeTruthy()
    expect(screen.getByText(/clinmesh data pack import/)).toBeTruthy()
    await user.unhover(disabledApplyHelp)
  })

  it('hides the Apply & Start New Epoch control completely in live world mode and renders single persistent Epoch copy in callout and rollback dialog', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
      if (url.pathname === '/api/assembly/v1/profile') {
        const base = buildAssemblyProfile()
        return Response.json({
          ...base,
          desiredProfile: {
            ...base.desiredProfile,
            worldMode: 'live',
            capabilityScope: 'specialist-lite',
          },
        })
      }
      if (url.pathname === '/api/data/v1/packs') return Response.json(SAMPLE_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: SAMPLE_ASSETS, total: SAMPLE_ASSETS.length })
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup()
    renderPage({
      session: {
        ...makeSession('administrator'),
        worldMode: 'live',
      },
    })

    const packRow = await screen.findByTestId('pack-entry-cn-renhe-general-2026-12-01.r1')
    expect(within(packRow).queryByRole('button', { name: /开启新 Epoch/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /开启新 Epoch/ })).toBeNull()
    expect(screen.queryByText('应用并开启新 Epoch')).toBeNull()

    const callout = screen.getByTestId('epoch-immutability-callout')
    expect(callout.textContent).toContain('单一常驻 Epoch')
    expect(callout.textContent).not.toContain('应用并开启新 Epoch')

    // Opening rollback modal in live mode uses single persistent Epoch copy rather than "下一次新 Epoch"
    await user.click(within(packRow).getByRole('button', { name: '回滚 cn-renhe-general 至上一版本' }))
    const rollbackDialog = await screen.findByRole('alertdialog')
    expect(rollbackDialog.textContent).toContain('单一常驻 Epoch')
    expect(rollbackDialog.textContent).not.toContain('下一次新 Epoch')
  })
})
