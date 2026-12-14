// @vitest-environment jsdom

import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VirtualTimeControl } from '../simulation/virtual-time-control.tsx'
import { StaffAccountsSettingsPage } from './staff-accounts-settings-page.tsx'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeLiveAdminSession(roleCode: SessionContext['actor']['roleCode'] = 'administrator'): SessionContext {
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-live',
      locationId: 'location-administration',
      organizationId: 'department-administration',
      practitionerId: `practitioner-${roleCode}`,
      practitionerRoleId: `pr-${roleCode}`,
      roleCode,
      scenarioRunId: 'live-run-1',
      workspaceId: 'workspace-live',
    },
    availableRoles: [{
      code: roleCode,
      id: `pr-${roleCode}`,
      locationId: 'location-administration',
      organizationId: 'department-administration',
      practitionerId: `practitioner-${roleCode}`,
      practitionerName: roleCode === 'administrator' ? '陈管理员' : '王医生',
    }],
    user: {
      email: `${roleCode}@hospital.example`,
      id: `user-${roleCode}`,
      name: roleCode === 'administrator' ? '陈管理员' : '王医生',
    },
    worldMode: 'live',
  }
}

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={client}>
      {ui}
    </QueryClientProvider>,
  )
}

describe('StaffAccountsSettingsPage & live-world UI guards', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('requires department (labeling hospital root as 全院出诊), requires ward for inpatient-doctor, marks confirm & secret attributes, and shows one-time activation code', async () => {
    const createBodies: unknown[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/identity/staff-accounts') && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          hospitalOrganizationId: 'org-hospital',
          departments: [
            { id: 'org-hospital', name: '心脑血管专科中心', isHospitalRoot: true },
            { id: 'dept-cardiology', name: '心内科', isHospitalRoot: false, parentOrganizationId: 'org-hospital' },
          ],
          wards: [
            { id: 'ward-cardio-1', name: '心内一病区', departmentId: 'dept-cardiology', departmentName: '心内科' },
          ],
          items: [
            {
              userId: 'user-admin',
              actorId: 'actor-admin',
              practitionerId: 'practitioner-admin',
              email: 'admin@hospital.example',
              displayName: '陈管理员',
              activated: true,
              status: 'active',
              createdAt: '2026-12-08T08:00:00.000Z',
              roles: [{
                practitionerRoleId: 'pr-admin',
                roleCode: 'administrator',
                departmentId: 'org-hospital',
                departmentName: '心脑血管专科中心',
                isHospitalWide: true,
                locationId: 'location-administration',
              }],
            },
          ],
        })
      }
      if (url.endsWith('/api/his/v1/identity/staff-accounts') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { input: unknown }
        createBodies.push(parsed.input)
        return jsonResponse({
          auditId: 'audit-1',
          data: {
            userId: 'user-new',
            actorId: 'actor-new',
            practitionerId: 'practitioner-new',
            email: 'dr.zhao@hospital.example',
            displayName: '赵医生',
            activationCode: 'cmact_secret_once_only_value',
            activationExpiresAt: '2026-12-09T08:00:00.000Z',
            roles: [
              {
                practitionerRoleId: 'pr-new-1',
                roleCode: 'outpatient-doctor',
                departmentId: 'org-hospital',
                departmentName: '心脑血管专科中心',
                isHospitalWide: true,
                locationId: 'loc-org-root',
              },
              {
                practitionerRoleId: 'pr-new-2',
                roleCode: 'inpatient-doctor',
                departmentId: 'dept-cardiology',
                departmentName: '心内科',
                isHospitalWide: false,
                wardId: 'ward-cardio-1',
                wardName: '心内一病区',
                locationId: 'ward-cardio-1',
              },
            ],
          },
          effects: [],
          requestId: 'req-1',
          warnings: [],
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const user = userEvent.setup()
    renderWithQuery(<StaffAccountsSettingsPage locale="zh-CN" session={makeLiveAdminSession()} />)

    // Directory renders existing admin with 全院出诊 badge
    expect(await screen.findByText('陈管理员')).toBeTruthy()
    expect(screen.getAllByText('全院出诊').length).toBeGreaterThanOrEqual(1)

    const submitButton = screen.getByRole('button', { name: '创建职工账号并签发激活码' })
    expect(submitButton.hasAttribute('data-agent-confirm')).toBe(true)

    await user.type(screen.getByLabelText('职工邮箱'), 'dr.zhao@hospital.example')
    await user.type(screen.getByLabelText('职工姓名'), '赵医生')

    // Submitting without department is blocked locally
    await user.click(submitButton)
    expect(await screen.findByText(/必须选定所属科室/)).toBeTruthy()
    expect(createBodies).toHaveLength(0)

    // Select hospital root ("心脑血管专科中心（全院出诊）") on row 0 -> shows explicit 全院出诊 badge
    await user.click(screen.getByRole('combobox', { name: '所属科室 #1' }))
    await user.click(await screen.findByRole('option', { name: '心脑血管专科中心（全院出诊）' }))
    expect(screen.getByTestId('hospital-wide-badge-0')).toBeTruthy()

    // Add second assignment for inpatient-doctor (multi-department / inpatient practice)
    await user.click(screen.getByRole('button', { name: '新增多科室岗位' }))
    await user.click(screen.getByRole('combobox', { name: '执业岗位 #2' }))
    await user.click(await screen.findByRole('option', { name: '住院医生' }))

    await user.click(screen.getByRole('combobox', { name: '所属科室 #2' }))
    await user.click(await screen.findByRole('option', { name: '心内科' }))

    // Inpatient-doctor without ward MUST be blocked
    await user.click(submitButton)
    expect(await screen.findByText(/住院医生与病区护士岗位必须选定所属病区/)).toBeTruthy()
    expect(createBodies).toHaveLength(0)

    // Select ward and submit
    await user.click(screen.getByRole('combobox', { name: '所属病区 #2' }))
    await user.click(await screen.findByRole('option', { name: '心内一病区（心内科）' }))
    await user.click(submitButton)

    // One-time activation code displayed inside data-agent-secret container
    const issuedCard = await screen.findByTestId('issued-activation-card')
    expect(issuedCard.hasAttribute('data-agent-secret')).toBe(true)
    const codeEl = within(issuedCard).getByTestId('issued-activation-code')
    expect(codeEl.textContent).toBe('cmact_secret_once_only_value')
    expect(codeEl.hasAttribute('data-agent-secret')).toBe(true)

    // Copying activation link MUST use URL fragment (#code=...) rather than query string (?code=...)
    const copiedValues: string[] = []
    const writeTextMock = vi.fn(async (text: string) => {
      copiedValues.push(text)
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })
    await user.click(within(issuedCard).getByRole('button', { name: '复制 /activate 链接' }))
    expect(copiedValues).toHaveLength(1)
    expect(copiedValues[0]).toContain('/activate#code=cmact_secret_once_only_value')
    expect(copiedValues[0]).not.toContain('?code=')

    // Clipboard failure surfaces a clear alert instead of an unhandled rejection
    writeTextMock.mockRejectedValueOnce(new Error('Clipboard permission denied'))
    await user.click(within(issuedCard).getByRole('button', { name: '复制激活码' }))
    expect(await within(issuedCard).findByText(/剪贴板写入被拒绝/)).toBeTruthy()

    expect(createBodies).toEqual([{
      email: 'dr.zhao@hospital.example',
      displayName: '赵医生',
      roleAssignments: [
        { roleCode: 'outpatient-doctor', departmentId: 'org-hospital' },
        { roleCode: 'inpatient-doctor', departmentId: 'dept-cardiology', wardId: 'ward-cardio-1' },
      ],
    }])

    // Dismissing clears the one-time activation code from screen
    await user.click(within(issuedCard).getByRole('button', { name: '清除激活码显示' }))
    await waitFor(() => {
      expect(screen.queryByTestId('issued-activation-card')).toBeNull()
    })
  })

  it('blocks non-administrator roles and hides VirtualTimeControl completely in live mode without calling /api/sim/v1/*', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const doctorLiveSession = makeLiveAdminSession('outpatient-doctor')

    renderWithQuery(
      <div>
        <StaffAccountsSettingsPage locale="zh-CN" session={doctorLiveSession} />
        <VirtualTimeControl locale="zh-CN" session={doctorLiveSession} />
      </div>,
    )

    expect(screen.getByText('仅限人类管理员操作')).toBeTruthy()
    expect(screen.queryByText('场景虚拟时间')).toBeNull()
    expect(screen.queryByRole('button', { name: '推进虚拟时间' })).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('switches safely between administrator and non-administrator roles without violating React Rules of Hooks', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/identity/staff-accounts')) {
        return jsonResponse({
          hospitalOrganizationId: 'org-hospital',
          departments: [{ id: 'org-hospital', name: '心脑血管专科中心', isHospitalRoot: true }],
          wards: [],
          items: [],
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const adminSession = makeLiveAdminSession('administrator')
    const nurseSession = makeLiveAdminSession('followup-nurse')
    const view = render(
      <QueryClientProvider client={client}>
        <StaffAccountsSettingsPage locale="zh-CN" session={adminSession} />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('职工账号与一次性激活')).toBeTruthy()

    // 管理员切换到非管理员岗位时同步重渲染不得触发 Hooks 数量不一致崩溃
    view.rerender(
      <QueryClientProvider client={client}>
        <StaffAccountsSettingsPage locale="zh-CN" session={nurseSession} />
      </QueryClientProvider>,
    )
    expect(screen.getByText('仅限人类管理员操作')).toBeTruthy()

    // 非管理员切换回管理员岗位同样保持 Hook 调用次序稳定
    view.rerender(
      <QueryClientProvider client={client}>
        <StaffAccountsSettingsPage locale="zh-CN" session={adminSession} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('职工账号与一次性激活')).toBeTruthy()
  })
})
