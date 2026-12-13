// @vitest-environment jsdom

import './workspace-catalogs.ts'
import {
  CAPABILITY_PORT_KEYS,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type CapabilityPortKey,
  type CapabilitySyncStatus,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboundSyncStatusBanner } from './inbound-sync-banner.tsx'

function buildCapabilitiesResponse(
  syncStatusOverrides: Partial<Record<CapabilityPortKey, CapabilitySyncStatus>> = {},
): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: syncStatusOverrides[portKey] === undefined ? 'internal' : 'external-adapter',
      accessLevel: syncStatusOverrides[portKey] === undefined ? 'full-internal' : 'L1-readonly',
      readOnly: syncStatusOverrides[portKey] !== undefined,
      sourceLabelZh: portKey === 'critical-alert-status'
        ? '院内危急值状态流'
        : portKey === 'diagnostic-report-feed'
          ? '院内 LIS 报告回传'
          : 'ClinMesh 内置模块',
      ...(syncStatusOverrides[portKey] === undefined ? {} : { syncStatus: syncStatusOverrides[portKey] }),
    })),
    plugins: [],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: false })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('InboundSyncStatusBanner', () => {
  it('does not render when all inbound capability ports are healthy or omitted', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/assembly/v1/capabilities') {
        return Response.json(buildCapabilitiesResponse({
          'critical-alert-status': 'ok',
          'diagnostic-report-feed': 'ok',
        }))
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <InboundSyncStatusBanner isAdministrator locale="zh-CN" />
      </QueryClientProvider>,
    )

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByTestId('inbound-sync-interrupted-banner')).toBeNull()
    expect(screen.queryByText('状态同步中断')).toBeNull()
  })

  it('renders 状态同步中断 alert banner listing interrupted ports and navigates admin to capabilities matrix', async () => {
    const user = userEvent.setup()
    const onOpenModulesSettings = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/assembly/v1/capabilities') {
        return Response.json(buildCapabilitiesResponse({
          'critical-alert-status': 'interrupted',
          'diagnostic-report-feed': 'interrupted',
          'patient-encounter-feed': 'ok',
        }))
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <InboundSyncStatusBanner
          isAdministrator
          locale="zh-CN"
          onOpenModulesSettings={onOpenModulesSettings}
        />
      </QueryClientProvider>,
    )

    const banner = await screen.findByTestId('inbound-sync-interrupted-banner')
    expect(banner.getAttribute('data-interrupted-ports')).toBe('diagnostic-report-feed,critical-alert-status')
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('状态同步中断')).toBeTruthy()
    expect(banner.textContent).toContain('检查检验与病理报告流（院内 LIS 报告回传）')
    expect(banner.textContent).toContain('危急值状态流（院内危急值状态流）')

    const button = screen.getByRole('button', { name: '查看能力矩阵' })
    await user.click(button)
    expect(onOpenModulesSettings).toHaveBeenCalledTimes(1)
  })

  it('hides admin navigation button for non-administrators and clears banner when sync recovers', async () => {
    let status: CapabilitySyncStatus = 'interrupted'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/assembly/v1/capabilities') {
        return Response.json(buildCapabilitiesResponse({ 'critical-alert-status': status }))
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <InboundSyncStatusBanner
          isAdministrator={false}
          locale="en-US"
          onOpenModulesSettings={vi.fn()}
        />
      </QueryClientProvider>,
    )

    const banner = await screen.findByTestId('inbound-sync-interrupted-banner')
    expect(banner.textContent).toContain('Sync status interrupted')
    expect(banner.textContent).toContain('Critical Alert Status')
    expect(screen.queryByRole('button', { name: 'View capabilities' })).toBeNull()

    status = 'ok'
    await queryClient.invalidateQueries({ queryKey: ['runtime', 'capabilities'] })

    await vi.waitFor(() => {
      expect(screen.queryByTestId('inbound-sync-interrupted-banner')).toBeNull()
    })
  })
})
