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
import * as clinicalResearchEgress from './clinical-research-egress.ts'
import { AppearanceProvider } from '../../shell/appearance-context.tsx'
import { ClinicalResearchSpaceSlot, PluginRegistryProvider } from '../../shell/plugin-registry.tsx'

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

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('湖仓', () => {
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
