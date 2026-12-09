// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
} from '@clinmesh/contracts/runtime-assembly'
import { TooltipProvider } from '@clinmesh/ui/components/tooltip'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImagingRequestList, useImagingViewState } from '../features/outpatient/imaging-page.tsx'
import { SettingsWorkspace } from '../features/settings/settings-workspace.tsx'
import * as clinicalResearchEgress from '../plugins/lakehouse/clinical-research-egress.ts'
import { AppearanceProvider } from './appearance-context.tsx'
import { AppRail } from './app-rail.tsx'
import {
  ArtifactRemotesSettingsSlot,
  ClinicalResearchSpaceSlot,
  CollaborationCanvasSettingsSlot,
  DEFAULT_WEB_ENABLED_PLUGINS,
  ImagingViewerSlot,
  PluginRegistryProvider,
  listInstalledWebPlugins,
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
  it('discovers all 4 optional frontend plugins lazily via import.meta.glob', () => {
    expect(listInstalledWebPlugins().toSorted()).toEqual([
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'remote-distribution',
    ])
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

  it('hides clinical research rail entry when lakehouse plugin is disabled and shows it when enabled', () => {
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
      </PluginRegistryProvider>,
    )
    expect(screen.getAllByTestId('plugin-disabled-notice')).toHaveLength(3)
    expect(screen.getByText('临床科研（湖仓）插件未启用')).toBeTruthy()
    expect(screen.getByText('远端分发插件未启用')).toBeTruthy()
    expect(screen.getByText('协作画布插件未启用')).toBeTruthy()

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

  it('lazily loads ClinicalResearchSpace when lakehouse is enabled and routes CSV export through assertClinicalResearchCsvExportAllowed', async () => {
    const user = userEvent.setup()
    const egressSpy = vi.spyOn(clinicalResearchEgress, 'assertClinicalResearchCsvExportAllowed')
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-csv')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const allowedCapabilities: CapabilityMatrixResponse = {
      items: CAPABILITY_PORT_KEYS.map(portKey => ({
        portKey,
        provider: 'internal',
        accessLevel: 'full-internal',
        readOnly: false,
        sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
      })),
      plugins: [
        { moduleId: 'drg-cn', enabled: true },
        { moduleId: 'remote-distribution', enabled: false },
        { moduleId: 'voice', enabled: true },
        { moduleId: 'fhir-interop', enabled: true },
        { moduleId: 'collaboration-canvas', enabled: false },
        { moduleId: 'imaging-viewer', enabled: false },
        { moduleId: 'lakehouse', enabled: true },
        { moduleId: 'agent-mirage', enabled: false },
      ],
      deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: true })),
      launchSignature: 'disabled',
      referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
      guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
      agentWriteApproval: [],
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        return new Response(JSON.stringify(allowedCapabilities), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/data/v1/lakehouse/research/export.csv')) {
        return new Response('\uFEFFPatientID,Identifier,Name,Gender,BirthDate,Age\npat-1,MRN-001,张三,male,1980-01-01,46', {
          status: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
        })
      }
      if (url.includes('/api/sim/v1/scenario-runs/current')) {
        return new Response(JSON.stringify({
          epoch: 'epoch-1',
          scenarioId: 'cardiology-demo',
          scenarioRunId: 'run-1',
          status: 'active',
          virtualTime: '2026-12-01T08:00:00Z',
          workspaceId: 'ws-demo',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        items: [{
          id: 'pat-1',
          identifier: 'MRN-001',
          name: '合成张三',
          gender: 'male',
          birthDate: '1980-01-01',
          synthetic: true,
          versionId: '1',
        }],
        total: 1,
        page: 1,
        pageSize: 20,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    renderWithProviders(
      <PluginRegistryProvider enabledModules={['lakehouse']}>
        <ClinicalResearchSpaceSlot
          locale="zh-CN"
          onNavigate={() => undefined}
          session={makeSession('outpatient-doctor')}
        />
      </PluginRegistryProvider>,
    )

    await screen.findByText('MRN-001')
    const exportBtn = await screen.findByTestId('research-export-csv-btn') as HTMLButtonElement
    await waitFor(() => expect(exportBtn.disabled).toBe(false))
    await user.click(exportBtn)

    expect(egressSpy).toHaveBeenCalledWith({
      roleCode: 'outpatient-doctor',
      capabilities: allowedCapabilities,
    })
    await waitFor(() => {
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1)
    })
  })
})
