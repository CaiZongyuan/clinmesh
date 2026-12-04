// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DepartmentPortal,
  formatDepartmentRoleTitle,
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
})
