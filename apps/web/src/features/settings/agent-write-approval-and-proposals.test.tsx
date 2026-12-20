// @vitest-environment jsdom

import type {
  AgentActionProposal,
  AgentWriteApprovalReadResponse,
} from '@clinmesh/contracts/agent-actions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentActionPendingApprovalsPanel } from '../data-governance/agent-action-pending-approvals-panel.tsx'
import { setPagePractitionerRole } from '../../shell/page-practitioner-role.ts'
import { AgentWriteApprovalSettingsPage } from './agent-write-approval-settings-page.tsx'

function makeSession(roleCode: SessionContext['actor']['roleCode'] = 'administrator'): SessionContext {
  const roleId = `practitioner-role-${roleCode}`
  setPagePractitionerRole(roleId)
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-1',
      locationId: roleCode === 'administrator' ? 'location-administrator' : 'location-outpatient-doctor',
      organizationId: 'organization-clinmesh',
      practitionerId: `practitioner-${roleCode}`,
      practitionerRoleId: roleId,
      roleCode,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [{
      code: roleCode,
      id: roleId,
      locationId: roleCode === 'administrator' ? 'location-administrator' : 'location-outpatient-doctor',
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

const SAMPLE_APPROVAL_SETTINGS: AgentWriteApprovalReadResponse = {
  assemblyVersion: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
  operations: {
    'inbound.backfill.trigger': 'batch',
    'inbound.dead-letter.retry': 'per-item',
    'encounter.consultation.ask': 'auto',
    'inpatient.material-estimate.request': 'per-item',
  },
  items: [
    {
      operationId: 'inbound.backfill.trigger',
      summary: '触发指定入站数据源的缺口补拉任务',
      ownerModule: 'kernel',
      roles: ['administrator'],
      worlds: ['sandbox', 'live'],
      mode: 'batch',
      isCustom: true,
    },
    {
      operationId: 'inbound.dead-letter.retry',
      summary: '重放入站死信队列中的失败消息',
      ownerModule: 'kernel',
      roles: ['administrator'],
      worlds: ['sandbox', 'live'],
      mode: 'per-item',
      isCustom: false,
    },
    {
      operationId: 'encounter.consultation.ask',
      summary: '向门诊就诊患者追加追问并等待回复',
      ownerModule: 'outpatient',
      roles: ['outpatient-doctor'],
      worlds: ['sandbox'],
      mode: 'auto',
      isCustom: true,
    },
    {
      operationId: 'inpatient.material-estimate.request',
      summary: '请求住院手术耗材预计分析',
      ownerModule: 'billing',
      roles: ['inpatient-doctor'],
      worlds: ['sandbox', 'live'],
      mode: 'per-item',
      isCustom: false,
    },
  ],
}

const PROPOSAL_BATCH_1: AgentActionProposal = {
  proposalId: '11111111-1111-4111-8111-111111111111',
  operationId: 'inbound.backfill.trigger',
  commandOperation: 'inbound.backfill.trigger',
  operationSummary: '触发指定入站数据源的缺口补拉任务',
  ownerModule: 'kernel',
  allowedRoles: ['administrator'],
  input: { portKey: 'patient-encounter-feed', sourceSystem: 'his-a' },
  expectedVersions: {},
  patientId: null,
  subjectKind: null,
  subjectId: null,
  proposedByActorId: 'agent-ops-1',
  delegatedPractitionerRoleId: 'practitioner-role-administrator',
  agentGrantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  delegatingActorId: null,
  delegatedSessionId: null,
  rationale: '补齐 09:00-09:10 入站事件缺口',
  approvalMode: 'batch',
  status: 'pending',
  decidedByActorId: null,
  decidedByPractitionerRoleId: null,
  decidedAt: null,
  decisionNote: null,
  executionActorId: null,
  executionIdempotencyKey: 'proposal-exec:11111111-1111-4111-8111-111111111111',
  receipt: null,
  error: null,
  createdAt: '2026-12-09T09:00:00.000Z',
  updatedAt: '2026-12-09T09:00:00.000Z',
}

const PROPOSAL_BATCH_2: AgentActionProposal = {
  ...PROPOSAL_BATCH_1,
  proposalId: '22222222-2222-4222-8222-222222222222',
  rationale: '补齐 09:10-09:20 入站事件缺口',
  executionIdempotencyKey: 'proposal-exec:22222222-2222-4222-8222-222222222222',
}

const PROPOSAL_PER_ITEM: AgentActionProposal = {
  ...PROPOSAL_BATCH_1,
  proposalId: '33333333-3333-4333-8333-333333333333',
  operationId: 'inbound.dead-letter.retry',
  commandOperation: 'inbound.dead-letter.retry',
  operationSummary: '重放入站死信队列中的失败消息',
  rationale: '重试解析恢复后的死信消息',
  approvalMode: 'per-item',
  executionIdempotencyKey: 'proposal-exec:33333333-3333-4333-8333-333333333333',
}

function withQueryClient(element: React.JSX.Element) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {element}
    </QueryClientProvider>,
  )
}

describe('Tier-2 approval settings page & pending approval lists', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders Tier-2 approval settings grouped by module, marks save button data-agent-confirm, and persists updates', async () => {
    const putCalls: Array<{ body: unknown; idempotencyKey: string | null }> = []
    let currentSettings = structuredClone(SAMPLE_APPROVAL_SETTINGS)

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/admin/agent-write-approval' && (!init?.method || init.method === 'GET')) {
        return Response.json(currentSettings)
      }
      if (url.pathname === '/api/his/v1/admin/agent-write-approval' && init?.method === 'PUT') {
        const headers = new Headers(init.headers)
        const body = JSON.parse(String(init.body)) as {
          expectedAssemblyVersion: string
          operations: Record<string, 'per-item' | 'batch' | 'auto'>
        }
        putCalls.push({ body, idempotencyKey: headers.get('idempotency-key') })
        currentSettings = {
          ...currentSettings,
          assemblyVersion: '2026-12-09T00:05:00.000Z',
          updatedAt: '2026-12-09T00:05:00.000Z',
          operations: { ...currentSettings.operations, ...body.operations },
          items: currentSettings.items.map(item => ({
            ...item,
            mode: body.operations[item.operationId] ?? item.mode,
          })),
        }
        return Response.json({
          auditId: 'audit-approval-1',
          data: currentSettings,
          effects: [{ kind: 'updated', reference: 'RuntimeAssembly/agent-write-approval', versionId: currentSettings.updatedAt }],
          requestId: 'req-approval-1',
          warnings: [],
        })
      }
      if (url.pathname === '/api/his/v1/agent-actions/proposals') {
        return Response.json({ items: [], total: 0, limit: 100, offset: 0 })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup()
    withQueryClient(
      <AgentWriteApprovalSettingsPage
        locale="zh-CN"
        session={makeSession('administrator')}
      />,
    )

    // Grouped by module
    const kernelGroup = await screen.findByTestId('approval-module-group-kernel')
    expect(within(kernelGroup).getByText('inbound.backfill.trigger')).toBeTruthy()
    expect(within(kernelGroup).getByText('inbound.dead-letter.retry')).toBeTruthy()
    expect(screen.getByTestId('approval-module-group-outpatient')).toBeTruthy()
    expect(screen.getByTestId('approval-module-group-billing')).toBeTruthy()

    // Save button carries data-agent-confirm and starts disabled
    const saveBtn = screen.getByTestId('save-agent-write-approval-btn')
    expect(saveBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(saveBtn.hasAttribute('disabled')).toBe(true)

    // Change inbound.dead-letter.retry from per-item to batch
    await user.click(screen.getByTestId('approval-mode-inbound.dead-letter.retry-batch'))
    expect(saveBtn.hasAttribute('disabled')).toBe(false)

    await user.click(saveBtn)

    await waitFor(() => {
      expect(putCalls).toHaveLength(1)
    })
    expect(putCalls[0]!.idempotencyKey).toBeTruthy()
    expect(putCalls[0]!.body).toEqual({
      expectedAssemblyVersion: '2026-12-09T00:00:00.000Z',
      operations: {
        'inbound.dead-letter.retry': 'batch',
      },
    })
    expect(await screen.findByTestId('agent-write-approval-saved-alert')).toBeTruthy()
  })

  it('does not call admin approval settings endpoint for non-admin roles while showing role pending approvals', async () => {
    const requestedPaths: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      requestedPaths.push(url.pathname)
      if (url.pathname === '/api/his/v1/agent-actions/proposals') {
        return Response.json({ items: [], total: 0, limit: 100, offset: 0 })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    withQueryClient(
      <AgentWriteApprovalSettingsPage
        locale="zh-CN"
        session={makeSession('outpatient-doctor')}
      />,
    )

    expect(await screen.findByTestId('role-summary-empty-proposals')).toBeTruthy()
    expect(requestedPaths).not.toContain('/api/his/v1/admin/agent-write-approval')
  })

  it('renders non-patient and role-grouped pending approval lists, locks per-item out of batch selection, and batch-approves batch-mode proposals', async () => {
    const approveBodies: unknown[] = []
    const requestedUrls: string[] = []
    let remaining: AgentActionProposal[] = [PROPOSAL_BATCH_1, PROPOSAL_BATCH_2, PROPOSAL_PER_ITEM]

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      requestedUrls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
      if (url.pathname === '/api/his/v1/agent-actions/proposals' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          items: remaining,
          total: remaining.length,
          limit: 100,
          offset: 0,
        })
      }
      if (url.pathname === '/api/his/v1/agent-actions/proposals/actions/approve' && init?.method === 'POST') {
        const headers = new Headers(init.headers)
        expect(headers.get('idempotency-key')).toBeTruthy()
        const body = JSON.parse(String(init.body)) as { input: { proposalIds: string[] } }
        approveBodies.push(body)
        const executed1: AgentActionProposal = {
          ...PROPOSAL_BATCH_1,
          status: 'executed',
          decidedByActorId: 'actor-administrator',
          decidedByPractitionerRoleId: 'practitioner-role-administrator',
          decidedAt: '2026-12-09T09:05:00.000Z',
          executionActorId: 'actor-administrator',
          updatedAt: '2026-12-09T09:05:00.000Z',
        }
        remaining = [PROPOSAL_PER_ITEM]
        return Response.json({
          auditId: 'audit-batch-1',
          data: {
            results: [
              { proposalId: PROPOSAL_BATCH_1.proposalId, ok: true, proposal: executed1, error: null },
              {
                proposalId: PROPOSAL_BATCH_2.proposalId,
                ok: false,
                proposal: { ...PROPOSAL_BATCH_2, status: 'failed' },
                error: { code: 'WORKFLOW_CONFLICT', message: '目标源正在补拉中', httpStatus: 409 },
              },
            ],
          },
          effects: [],
          requestId: 'req-batch-1',
          warnings: [],
        })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup()
    withQueryClient(
      <AgentActionPendingApprovalsPanel
        locale="zh-CN"
        scope="non-patient"
        session={makeSession('administrator')}
      />,
    )

    expect(await screen.findByTestId(`proposal-row-${PROPOSAL_BATCH_1.proposalId}`)).toBeTruthy()
    expect(requestedUrls.some(entry => entry.includes('nonPatientOnly=true'))).toBe(true)

    // Per-item checkbox MUST be disabled (cannot be batch-selected)
    const perItemCheckbox = screen.getByTestId(`proposal-select-${PROPOSAL_PER_ITEM.proposalId}`)
    expect(
      perItemCheckbox.hasAttribute('disabled') || perItemCheckbox.getAttribute('aria-disabled') === 'true',
    ).toBe(true)

    // Approve buttons carry data-agent-confirm
    expect(screen.getByTestId('non-patient-batch-approve-btn').hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.getByTestId(`proposal-approve-${PROPOSAL_PER_ITEM.proposalId}`).hasAttribute('data-agent-confirm')).toBe(true)

    // Select both batch-mode proposals via select-all and submit batch approve
    await user.click(screen.getByTestId('non-patient-select-all-batch'))
    await user.click(screen.getByTestId('non-patient-batch-approve-btn'))

    await waitFor(() => {
      expect(approveBodies).toHaveLength(1)
    })
    expect(approveBodies[0]).toEqual({
      input: {
        proposalIds: [PROPOSAL_BATCH_1.proposalId, PROPOSAL_BATCH_2.proposalId],
      },
    })

    // Shows partial per-item batch results
    const resultsBanner = await screen.findByTestId('non-patient-approval-results')
    expect(resultsBanner.textContent).toContain('成功 1 条')
    expect(resultsBanner.textContent).toContain('失败 1 条')
    expect(resultsBanner.textContent).toContain('WORKFLOW_CONFLICT')
  })

  it('clears previous approval results and selection when switching actor role or epoch', async () => {
    let currentProposals: AgentActionProposal[] = [PROPOSAL_BATCH_1, PROPOSAL_BATCH_2]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/agent-actions/proposals' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          items: currentProposals,
          total: currentProposals.length,
          limit: 100,
          offset: 0,
        })
      }
      if (url.pathname === '/api/his/v1/agent-actions/proposals/actions/approve' && init?.method === 'POST') {
        currentProposals = []
        return Response.json({
          auditId: 'audit-batch-switch',
          data: {
            results: [
              { proposalId: PROPOSAL_BATCH_1.proposalId, ok: true, proposal: { ...PROPOSAL_BATCH_1, status: 'executed' }, error: null },
            ],
          },
          effects: [],
          requestId: 'req-batch-switch',
          warnings: [],
        })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const adminSession = makeSession('administrator')
    const doctorSession = makeSession('inpatient-doctor')

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AgentActionPendingApprovalsPanel
          locale="zh-CN"
          scope="role-summary"
          session={adminSession}
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId(`proposal-row-${PROPOSAL_BATCH_1.proposalId}`)).toBeTruthy()
    await user.click(screen.getByTestId(`proposal-select-${PROPOSAL_BATCH_1.proposalId}`))
    await user.click(screen.getByTestId('role-summary-batch-approve-btn'))
    expect(await screen.findByTestId('role-summary-approval-results')).toBeTruthy()

    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentActionPendingApprovalsPanel
          locale="zh-CN"
          scope="role-summary"
          session={doctorSession}
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('role-summary-empty-proposals')).toBeTruthy()
    expect(screen.queryByTestId('role-summary-approval-results')).toBeNull()
  })
})
