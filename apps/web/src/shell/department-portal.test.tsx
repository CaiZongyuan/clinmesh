// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DepartmentPortal,
  formatDepartmentRoleTitle,
  getClinicalGovernanceRoles,
  hasGovernancePrivilege,
  isClinicalGovernanceChief,
  sanitizePreviewLabel,
  shouldShowDepartmentPortal,
} from './department-portal.tsx'

afterEach(() => {
  cleanup()
})

const previewMultiRoleSession: SessionContext = {
  actor: {
    actorId: 'actor-preview-doctor',
    epoch: 'epoch-1',
    locationId: 'location-clinic-cardio-3',
    organizationId: 'department-cardiology',
    practitionerId: 'practitioner-preview-doctor',
    practitionerRoleId: 'practitioner-role-preview-cardio-opd',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    {
      code: 'administrator',
      id: 'practitioner-role-preview-admin',
      locationId: 'location-administrator',
      locationName: '专病管理后台',
      organizationId: 'organization-clinmesh',
      organizationName: '安康市中心医院',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
    {
      code: 'outpatient-doctor',
      id: 'practitioner-role-preview-cardio-opd',
      locationId: 'location-clinic-cardio-3',
      locationName: '门诊 3 诊室',
      organizationId: 'department-cardiology',
      organizationName: '心血管内科',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
    {
      code: 'inpatient-doctor',
      id: 'practitioner-role-preview-cardio-ward',
      locationId: 'ward-general',
      locationName: '心内一病区',
      organizationId: 'organization-inpatient-medicine',
      organizationName: '心血管内科',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
    {
      code: 'outpatient-doctor',
      id: 'practitioner-role-preview-endo-opd',
      locationId: 'location-clinic-endo-2',
      locationName: '门诊 2 诊室',
      organizationId: 'department-endocrinology',
      organizationName: '内分泌科',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
  ],
  hospitalName: '安康市中心医院',
  previewMode: true,
  roleSelectedExplicitly: false,
  user: {
    email: 'linhai@demo.clinmesh.local',
    id: 'user-preview-doctor',
    name: '林海 主任医师',
  },
}

describe('DepartmentPortal (#671)', () => {
  it('仅在 Preview 模式且存在多临床执业身份且未显式选科时自动进入选科页', () => {
    expect(shouldShowDepartmentPortal(previewMultiRoleSession)).toBe(true)
    expect(shouldShowDepartmentPortal({ ...previewMultiRoleSession, roleSelectedExplicitly: true })).toBe(false)
    expect(shouldShowDepartmentPortal({ ...previewMultiRoleSession, previewMode: false })).toBe(false)
    expect(shouldShowDepartmentPortal({
      ...previewMultiRoleSession,
      availableRoles: [previewMultiRoleSession.availableRoles[1]!],
    })).toBe(false)
  })

  it('格式化临床科室名称并在 Preview 模式下净化研发词', () => {
    expect(formatDepartmentRoleTitle(previewMultiRoleSession.availableRoles[1]!, 'zh-CN', true)).toBe('心血管内科 · 门诊 3 诊室')
    expect(formatDepartmentRoleTitle(previewMultiRoleSession.availableRoles[2]!, 'zh-CN', true)).toBe('心内一病区')
    expect(formatDepartmentRoleTitle(previewMultiRoleSession.availableRoles[3]!, 'zh-CN', true)).toBe('内分泌科 · 门诊 2 诊室')
    expect(sanitizePreviewLabel('合成临床仿真医院 Scenario Run', true)).toBe('临床医院')
  })

  it('渲染 3 个临床科室卡片、不出现研发词并在点击时触发 selectRole', () => {
    const onSelectRole = vi.fn()
    const onSignOut = vi.fn()

    const { container } = render(
      <DepartmentPortal
        locale="zh-CN"
        onSelectRole={onSelectRole}
        onSignOut={onSignOut}
        pending={false}
        session={previewMultiRoleSession}
        signOutPending={false}
      />,
    )

    expect(screen.getByText('选择本次登录科室')).toBeTruthy()
    expect(screen.getByText('心血管内科 · 门诊 3 诊室')).toBeTruthy()
    expect(screen.getByText('心内一病区')).toBeTruthy()
    expect(screen.getByText('内分泌科 · 门诊 2 诊室')).toBeTruthy()

    const text = container.textContent ?? ''
    expect(text).not.toContain('合成')
    expect(text).not.toContain('仿真')
    expect(text).not.toContain('Scenario Run')

    fireEvent.click(screen.getByText('心内一病区'))
    expect(onSelectRole).toHaveBeenCalledWith('practitioner-role-preview-cardio-ward')
  })

  it('区分同自然人主任医师治理权限与默认研发管理员账号', () => {
    expect(hasGovernancePrivilege(previewMultiRoleSession)).toBe(true)
    expect(isClinicalGovernanceChief(previewMultiRoleSession)).toBe(true)
    expect(getClinicalGovernanceRoles(previewMultiRoleSession).map(role => role.id)).toEqual([
      'practitioner-role-preview-cardio-opd',
      'practitioner-role-preview-cardio-ward',
      'practitioner-role-preview-endo-opd',
    ])

    // 即使历史遗留会话停留在 preview-admin 角色，仍稳定识别为主任医师治理模型
    expect(isClinicalGovernanceChief({
      ...previewMultiRoleSession,
      actor: {
        ...previewMultiRoleSession.actor,
        locationId: 'location-administrator',
        organizationId: 'organization-clinmesh',
        practitionerRoleId: 'practitioner-role-preview-admin',
        roleCode: 'administrator',
      },
    })).toBe(true)

    // 默认研发管理员的代切岗位属于不同 practitionerId，不误判为主任医师治理模型
    const legacyAdminSession: SessionContext = {
      actor: {
        actorId: 'actor-administrator',
        epoch: 'epoch-1',
        locationId: 'location-administrator',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [
        {
          code: 'administrator',
          id: 'practitioner-role-administrator',
          locationId: 'location-administrator',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-administrator',
          practitionerName: '合成管理员',
        },
        {
          code: 'outpatient-doctor',
          id: 'practitioner-role-outpatient-doctor',
          locationId: 'location-outpatient-doctor',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-outpatient-doctor',
          practitionerName: '合成门诊医生',
        },
      ],
      user: {
        email: 'admin@demo.clinmesh.local',
        id: 'user-administrator',
        name: '合成管理员',
      },
    }
    expect(hasGovernancePrivilege(legacyAdminSession)).toBe(true)
    expect(isClinicalGovernanceChief(legacyAdminSession)).toBe(false)
    expect(getClinicalGovernanceRoles(legacyAdminSession)).toEqual([])

    // 普通单角色医生无治理权限
    const plainDoctorSession: SessionContext = {
      ...previewMultiRoleSession,
      availableRoles: [previewMultiRoleSession.availableRoles[1]!],
      previewMode: false,
    }
    expect(hasGovernancePrivilege(plainDoctorSession)).toBe(false)
    expect(isClinicalGovernanceChief(plainDoctorSession)).toBe(false)
  })

  it('在门户页右上角展示外部操作（如重置演示），不再展示返回当前工作台按钮', () => {
    const onSelectRole = vi.fn()
    const onSignOut = vi.fn()
    const onReset = vi.fn()

    render(
      <DepartmentPortal
        headerExtraActions={(
          <button onClick={onReset} type="button">重置演示</button>
        )}
        locale="zh-CN"
        onSelectRole={onSelectRole}
        onSignOut={onSignOut}
        pending={false}
        session={{ ...previewMultiRoleSession, roleSelectedExplicitly: true }}
        signOutPending={false}
      />,
    )

    expect(screen.queryByRole('button', { name: '返回当前工作台' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重置演示' }))
    expect(onReset).toHaveBeenCalledOnce()
  })
})
