// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { TooltipProvider } from '@clinmesh/ui/components/tooltip'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImagingRequestList, useImagingViewState } from '../features/outpatient/imaging-page.tsx'
import { SettingsWorkspace } from '../features/settings/settings-workspace.tsx'
import { AppearanceProvider } from './appearance-context.tsx'
import { AppRail } from './app-rail.tsx'
import {
  ArtifactRemotesSettingsSlot,
  ClinicalResearchSpaceSlot,
  CollaborationCanvasSettingsSlot,
  DEFAULT_WEB_ENABLED_PLUGINS,
  ImagingViewerSlot,
  MedicalSpatialClinicalViewerSlot,
  MedicalSpatialWorkbenchSlot,
  PluginRegistryProvider,
  listInstalledWebPlugins,
  isWebPluginInstalled,
} from './plugin-registry.tsx'
import { PersonalAgentSpace } from './spaces/personal-agent-space.tsx'

function makeSession(roleCode: SessionContext['actor']['roleCode'] = 'outpatient-doctor'): SessionContext {
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-1',
      practitionerRoleId: `pr-${roleCode}`,
      roleCode,
      scenarioRunId: 'run-1',
      workspaceId: 'ws-demo',
    },
    availableRoles: [],
    user: {
      email: `${roleCode}@demo.clinmesh.local`,
      id: `user-${roleCode}`,
      name: '合成用户',
    },
  }
}

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const appRootRef = { current: null }
  return render(
    <QueryClientProvider client={queryClient}>
      <AppearanceProvider
        appRootRef={appRootRef}
        legacyFontSize="standard"
        legacyTheme="light"
        onSyncLegacyPreferences={() => undefined}
      >
        <TooltipProvider>
          {ui}
        </TooltipProvider>
      </AppearanceProvider>
    </QueryClientProvider>,
  )
}

function ImagingReportHarness() {
  const view = useImagingViewState('case-1')
  return (
    <ImagingRequestList
      actions={{ canCorrect: false, onChanged: () => undefined, view }}
      locale="zh-CN"
      readOnly
      requests={[{
        id: 'img-req-1',
        encounterId: 'enc-1',
        patientId: 'pat-1',
        status: 'reported',
        indication: '咳嗽 3 天',
        service: {
          id: 'svc-cxr',
          code: 'DX-CHEST',
          name: '胸部正位片',
          department: '放射科',
          modality: 'DX',
          bodySite: '胸部',
          outpatientBilling: { id: 'p-1', version: 1, priceFen: 6000, currency: 'CNY', unit: '次', source: 'synthetic', effectiveOn: '2026-08-01' },
        },
        billing: { status: 'paid', chargeItemId: 'ci-1', amountFen: 6000, currency: 'CNY' },
        report: {
          diagnosticReportId: 'dr-1',
          diagnosticReportVersion: 1,
          studyId: 'study-1',
          technique: '立位后前位胸片',
          findings: '双肺纹理清晰，未见明显实质性渗出影。',
          impression: '胸片未见明显活动性病变。',
          issuedAt: '2026-08-24T10:00:00+08:00',
          revisionNumber: 1,
        },
        previousReports: [],
        versionId: '1',
      } as unknown as Parameters<typeof ImagingRequestList>[0]['requests'][number]]}
    />
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Frontend PluginRegistry & lazy plugin slots (W2-7)', () => {
  it('discovers all 5 optional frontend plugins lazily via import.meta.glob', () => {
    expect(listInstalledWebPlugins().toSorted()).toEqual([
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'medical-spatial',
      'remote-distribution',
    ])
  })

  it('插件目录缺失时发现列表为空，湖仓不可用', () => {
    expect(listInstalledWebPlugins({})).toEqual([])
    expect(isWebPluginInstalled('lakehouse', {})).toBe(false)
  })

  it('defaults to fail-closed empty plugin list before bootedModules resolves so imaging-viewer never loads prematurely', () => {
    expect(DEFAULT_WEB_ENABLED_PLUGINS).toEqual([])
    renderWithProviders(
      <PluginRegistryProvider>
        <ImagingReportHarness />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByRole('button', { name: /打开影像|Open images/ })).toBeNull()
  })

  it('renders imaging report text without viewer button or study fetch when imaging-viewer plugin is disabled', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    renderWithProviders(
      <PluginRegistryProvider enabledModules={[]}>
        <ImagingReportHarness />
      </PluginRegistryProvider>,
    )

    expect(screen.getByText('双肺纹理清晰，未见明显实质性渗出影。')).toBeTruthy()
    expect(screen.getByText('胸片未见明显活动性病变。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /打开影像|Open images/ })).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    const { container } = renderWithProviders(
      <PluginRegistryProvider enabledModules={[]}>
        <ImagingViewerSlot
          locale="zh-CN"
          source={{
            study: { available: true, examCode: 'chest-radiograph', series: [], studyId: 'study-1' },
            loadBlock: async () => new Uint8Array(),
          }}
        />
      </PluginRegistryProvider>,
    )
    expect(container.textContent).toBe('')
  })

  it('shows open-image button when imaging-viewer plugin is enabled', () => {
    renderWithProviders(
      <PluginRegistryProvider enabledModules={['imaging-viewer']}>
        <ImagingReportHarness />
      </PluginRegistryProvider>,
    )
    expect(screen.getByRole('button', { name: '打开影像' })).toBeTruthy()
  })

  it('controls research and 3D imaging rail entries independently by lakehouse and medical-spatial plugin enablement', () => {
    renderWithProviders(
      <PluginRegistryProvider enabledModules={['imaging-viewer']}>
        <AppRail
          activeSpace="clinical"
          locale="zh-CN"
          onOpenCommandPalette={() => undefined}
          onSelectSpace={() => undefined}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByRole('button', { name: '临床科研' })).toBeNull()
    expect(screen.queryByRole('button', { name: '医疗三维影像工作台' })).toBeNull()

    cleanup()

    renderWithProviders(
      <PluginRegistryProvider enabledModules={['imaging-viewer', 'lakehouse']}>
        <AppRail
          activeSpace="clinical"
          locale="zh-CN"
          onOpenCommandPalette={() => undefined}
          onSelectSpace={() => undefined}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.getByRole('button', { name: '临床科研' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '医疗三维影像工作台' })).toBeNull()

    cleanup()

    renderWithProviders(
      <PluginRegistryProvider enabledModules={['imaging-viewer', 'medical-spatial']}>
        <AppRail
          activeSpace="clinical"
          locale="zh-CN"
          onOpenCommandPalette={() => undefined}
          onSelectSpace={() => undefined}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByRole('button', { name: '临床科研' })).toBeNull()
    const imagingRailButton = screen.getByRole('button', { name: '医疗三维影像工作台' })
    expect(imagingRailButton).toBeTruthy()
    expect(imagingRailButton.textContent).toContain('医疗影像')
  })

  it('hides personal agent canvas tab when collaboration-canvas is disabled and renders disabled notices for disabled plugin pages', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [], total: 0, sessions: [], providers: [], localProviders: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    renderWithProviders(
      <PluginRegistryProvider enabledModules={['imaging-viewer']}>
        <PersonalAgentSpace
          clinicalHomePath="/consultation"
          locale="zh-CN"
          onNavigate={() => undefined}
          session={makeSession('outpatient-doctor')}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByTestId('agents-tab-open-artifact')).toBeNull()

    cleanup()

    renderWithProviders(
      <PluginRegistryProvider enabledModules={[]}>
        <ClinicalResearchSpaceSlot locale="zh-CN" onNavigate={() => undefined} session={makeSession('outpatient-doctor')} />
        <ArtifactRemotesSettingsSlot locale="zh-CN" session={makeSession('administrator')} />
        <CollaborationCanvasSettingsSlot locale="zh-CN" />
        <MedicalSpatialWorkbenchSlot locale="zh-CN" session={makeSession('outpatient-doctor')} />
        <MedicalSpatialClinicalViewerSlot locale="zh-CN" scopeKey="s1" studyId="study-1" />
      </PluginRegistryProvider>,
    )
    expect(screen.getAllByTestId('plugin-disabled-notice')).toHaveLength(4)
    expect(screen.getByText('临床科研（湖仓）插件未启用')).toBeTruthy()
    expect(screen.getByText('远端分发插件未启用')).toBeTruthy()
    expect(screen.getByText('协作画布插件未启用')).toBeTruthy()
    expect(screen.getByText('Medical Spatial 三维影像工作台插件未启用')).toBeTruthy()

    cleanup()

    renderWithProviders(
      <PluginRegistryProvider enabledModules={[]}>
        <SettingsWorkspace
          activeSection="artifactRemotes"
          fontSize="standard"
          locale="zh-CN"
          onFontSizeChange={() => undefined}
          onLocaleChange={() => undefined}
          onThemeChange={() => undefined}
          session={makeSession('administrator')}
          theme="light"
        />
      </PluginRegistryProvider>,
    )
    expect(screen.getByText('远端分发插件未启用')).toBeTruthy()
  })
})
