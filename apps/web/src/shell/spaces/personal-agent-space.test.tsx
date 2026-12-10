// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type DeploymentPolicyKey,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginRegistryProvider } from '../plugin-registry.tsx'
import { PersonalAgentSpace } from './personal-agent-space.tsx'

function buildSession(): SessionContext {
  return {
    actor: {
      actorId: 'actor-doctor-1',
      epoch: 'epoch-1',
      locationId: 'loc-1',
      organizationId: 'org-1',
      practitionerId: 'prac-doc-1',
      practitionerRoleId: 'pr-doc-1',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [],
    user: {
      email: 'doctor@demo.clinmesh.local',
      id: 'user-doc-1',
      name: '合成门诊医生',
    },
  }
}

function buildCapabilityMatrix(
  overrides: Partial<Record<DeploymentPolicyKey, boolean>> = {},
): CapabilityMatrixResponse {
  return {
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
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: false },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: overrides[item] ?? true,
    })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

const sampleArtifactSummary = {
  actorId: 'actor-doctor-1',
  archivedAt: null,
  artifactId: 'art_card0001',
  caseId: 'case-1',
  createdAt: '2026-12-08T01:00:00.000Z',
  currentRevision: 2,
  currentVersionId: 'artv_card0001_v2',
  encounterId: 'enc-1',
  epoch: 'epoch-1',
  kind: 'markdown' as const,
  originatingCallId: 'call-1',
  originatingSessionId: 'sess-1',
  patientId: 'pat-1',
  roleCode: 'outpatient-doctor',
  runtimeVersion: 'cm-widget-rt-v1',
  title: '肺炎抗菌方案复盘',
  updatedAt: '2026-12-08T02:00:00.000Z',
  workspaceId: 'workspace-demo',
}

const sampleArtifactDetail = {
  artifact: sampleArtifactSummary,
  latestVersion: {
    actorId: 'actor-doctor-1',
    artifactId: 'art_card0001',
    content: '# 肺炎抗菌方案复盘\n\n建议使用阿莫西林克拉维酸。',
    contentBytes: 64,
    contentHash: 'sha256-sample-hash',
    createdAt: '2026-12-08T02:00:00.000Z',
    language: 'markdown',
    parentVersionId: null,
    restoredFromVersionId: null,
    revision: 2,
    runtimeVersion: 'cm-widget-rt-v1',
    sourceSessionId: 'sess-1',
    sources: [],
    title: '肺炎抗菌方案复盘',
    versionId: 'artv_card0001_v2',
  },
}

function renderSpace() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <PluginRegistryProvider enabledModules={[]}>
          <PersonalAgentSpace
            clinicalHomePath="/doctor"
            locale="zh-CN"
            onNavigate={vi.fn()}
            session={buildSession()}
          />
        </PluginRegistryProvider>
      </QueryClientProvider>,
    ),
    queryClient,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PersonalAgentSpace artifact local-file-export deployment policy guard', () => {
  it('blocks artifact offline export in both grid and table views when local-file-export is closed or capabilities fail (fail-closed)', async () => {
    const user = userEvent.setup()
    let detailFetchCount = 0
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:blocked-export')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    let capabilitiesMode: 'disabled' | 'failed' = 'disabled'

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        if (capabilitiesMode === 'failed') {
          return new Response(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'unavailable' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return Response.json(buildCapabilityMatrix({ 'local-file-export': false }))
      }
      if (url.includes('/api/agents/memory')) {
        return Response.json({ items: [] })
      }
      if (url.includes('/api/agents/providers/catalog')) {
        return Response.json({
          discoveryEnabled: false,
          localProviders: [],
          serverDefault: { serverDefaultConfigured: false, activeProvider: null, defaultModel: null },
        })
      }
      if (url.includes('/api/agents/sessions')) {
        return Response.json({ sessions: [] })
      }
      if (url.includes('/api/artifacts/art_card0001')) {
        detailFetchCount += 1
        return Response.json(sampleArtifactDetail)
      }
      if (url.includes('/api/artifacts')) {
        return Response.json({ items: [sampleArtifactSummary], total: 1, nextCursor: null })
      }
      return Response.json({})
    }))

    // 1. Capabilities explicitly close local-file-export
    const first = renderSpace()
    await user.click(await screen.findByText(/我的产物/))
    await screen.findByText('肺炎抗菌方案复盘')

    const alert = await screen.findByTestId('personal-artifacts-export-policy-disabled-alert')
    expect(alert.textContent).toContain('导出到本机文件已被部署策略关闭')

    const gridExportBtn = screen.getByTestId('artifact-grid-export-btn-art_card0001') as HTMLButtonElement
    expect(gridExportBtn.disabled).toBe(true)
    expect(gridExportBtn.title).toContain('导出到本机文件已被部署策略关闭')

    // Switch to list/table view and verify export button is equally disabled with notice
    await user.click(screen.getByRole('button', { name: '列表视图' }))
    const tableExportBtn = await screen.findByTestId('artifact-table-export-btn-art_card0001') as HTMLButtonElement
    expect(tableExportBtn.disabled).toBe(true)
    expect(tableExportBtn.title).toContain('导出到本机文件已被部署策略关闭')

    expect(detailFetchCount).toBe(0)
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled()
    first.unmount()

    // 2. When /api/assembly/v1/capabilities fails (503), export remains fail-closed
    capabilitiesMode = 'failed'
    renderSpace()
    await user.click(await screen.findByText(/我的产物/))
    await screen.findByText('肺炎抗菌方案复盘')
    expect(await screen.findByTestId('personal-artifacts-export-policy-disabled-alert')).toBeTruthy()
    expect((screen.getByTestId('artifact-grid-export-btn-art_card0001') as HTMLButtonElement).disabled).toBe(true)
    expect(detailFetchCount).toBe(0)
  })

  it('allows artifact offline export in both grid and table views when local-file-export is permitted', async () => {
    const user = userEvent.setup()
    let detailFetchCount = 0
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:allowed-export')
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(buildCapabilityMatrix({ 'local-file-export': true }))
      }
      if (url.includes('/api/agents/memory')) {
        return Response.json({ items: [] })
      }
      if (url.includes('/api/agents/providers/catalog')) {
        return Response.json({
          discoveryEnabled: false,
          localProviders: [],
          serverDefault: { serverDefaultConfigured: false, activeProvider: null, defaultModel: null },
        })
      }
      if (url.includes('/api/agents/sessions')) {
        return Response.json({ sessions: [] })
      }
      if (url.includes('/api/artifacts/art_card0001')) {
        detailFetchCount += 1
        return Response.json(sampleArtifactDetail)
      }
      if (url.includes('/api/artifacts')) {
        return Response.json({ items: [sampleArtifactSummary], total: 1, nextCursor: null })
      }
      return Response.json({})
    }))

    renderSpace()
    await user.click(await screen.findByText(/我的产物/))
    await screen.findByText('肺炎抗菌方案复盘')

    const gridExportBtn = await screen.findByTestId('artifact-grid-export-btn-art_card0001') as HTMLButtonElement
    await waitFor(() => expect(gridExportBtn.disabled).toBe(false))
    expect(screen.queryByTestId('personal-artifacts-export-policy-disabled-alert')).toBeNull()

    await user.click(gridExportBtn)
    await waitFor(() => expect(detailFetchCount).toBe(1))
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '列表视图' }))
    const tableExportBtn = await screen.findByTestId('artifact-table-export-btn-art_card0001') as HTMLButtonElement
    expect(tableExportBtn.disabled).toBe(false)
    await user.click(tableExportBtn)
    await waitFor(() => expect(detailFetchCount).toBe(2))
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(2)
    expect(anchorClickSpy).toHaveBeenCalledTimes(2)
  })
})
