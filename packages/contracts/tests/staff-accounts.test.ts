import { describe, expect, it } from 'vitest'
import {
  getHisOperation,
  isHumanOnlyNoAgentGrantOperation,
} from '../src/his-operations.ts'
import {
  createStaffAccountInputSchema,
  staffActivationCompleteInputSchema,
  staffRoleAssignmentInputSchema,
} from '../src/staff-accounts.ts'

describe('staff-accounts contracts and identity.staff-account.* catalog operations', () => {
  it('enforces mandatory departmentId and inpatient wardId rules on staffRoleAssignmentInputSchema', () => {
    expect(staffRoleAssignmentInputSchema.parse({
      roleCode: 'outpatient-doctor',
      departmentId: 'department-cardiology',
    })).toEqual({
      roleCode: 'outpatient-doctor',
      departmentId: 'department-cardiology',
    })

    // 缺科室必须拒绝
    expect(staffRoleAssignmentInputSchema.safeParse({
      roleCode: 'outpatient-doctor',
      departmentId: '   ',
    }).success).toBe(false)
    expect(staffRoleAssignmentInputSchema.safeParse({
      roleCode: 'outpatient-doctor',
    }).success).toBe(false)

    // 住院医生与病区护士缺病区必须拒绝
    for (const inpatientRole of ['inpatient-doctor', 'ward-nurse'] as const) {
      const missingWard = staffRoleAssignmentInputSchema.safeParse({
        roleCode: inpatientRole,
        departmentId: 'organization-inpatient-medicine',
      })
      expect(missingWard.success, inpatientRole).toBe(false)
      expect(missingWard.error?.issues[0]?.message).toContain('STAFF_WARD_REQUIRED')

      expect(staffRoleAssignmentInputSchema.parse({
        roleCode: inpatientRole,
        departmentId: 'organization-inpatient-medicine',
        wardId: 'ward-general',
      })).toEqual({
        roleCode: inpatientRole,
        departmentId: 'organization-inpatient-medicine',
        wardId: 'ward-general',
      })
    }
  })

  it('supports multi-department assignments and rejects duplicate role/department/ward bindings', () => {
    const parsed = createStaffAccountInputSchema.parse({
      email: '  Doctor.Li@Hospital.Local ',
      displayName: '李医生',
      roleAssignments: [
        { roleCode: 'outpatient-doctor', departmentId: 'department-cardiology' },
        { roleCode: 'outpatient-doctor', departmentId: 'department-internal-medicine' },
      ],
    })
    expect(parsed.email).toBe('doctor.li@hospital.local')
    expect(parsed.roleAssignments).toHaveLength(2)

    expect(createStaffAccountInputSchema.safeParse({
      email: 'doctor.li@hospital.local',
      displayName: '李医生',
      roleAssignments: [
        { roleCode: 'outpatient-doctor', departmentId: 'department-cardiology' },
        { roleCode: 'outpatient-doctor', departmentId: 'department-cardiology' },
      ],
    }).success).toBe(false)

    expect(createStaffAccountInputSchema.safeParse({
      email: 'doctor.li@hospital.local',
      displayName: '李医生',
      roleAssignments: [],
    }).success).toBe(false)
  })

  it('registers identity.staff-account.create and identity.staff-account.list with strict high-risk-write & human-only invariants', () => {
    const createOp = getHisOperation('identity.staff-account.create')
    expect(createOp).toMatchObject({
      id: 'identity.staff-account.create',
      commandOperation: 'identity.staff-account.create',
      cliPath: ['admin', 'staff-accounts', 'create'],
      handlerOwner: 'IdentityService',
      http: { method: 'POST', path: '/api/his/v1/identity/staff-accounts' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'identity',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'high-risk-write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(isHumanOnlyNoAgentGrantOperation('identity.staff-account.create')).toBe(true)
    expect(isHumanOnlyNoAgentGrantOperation('catalog.concept-mappings.approve')).toBe(true)
    expect(isHumanOnlyNoAgentGrantOperation('catalog.concept-mappings.reject')).toBe(true)
    expect(isHumanOnlyNoAgentGrantOperation('catalog.concept-mappings.deprecate')).toBe(true)

    const listOp = getHisOperation('identity.staff-account.list')
    expect(listOp).toMatchObject({
      id: 'identity.staff-account.list',
      cliPath: ['admin', 'staff-accounts', 'list'],
      handlerOwner: 'IdentityService',
      http: { method: 'GET', path: '/api/his/v1/identity/staff-accounts' },
      identities: ['agent', 'human'],
      mode: 'query',
      ownerModule: 'identity',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'read',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })

    expect(staffActivationCompleteInputSchema.parse({
      activationCode: 'cmact_1234',
      password: 'twelve-chars',
    })).toEqual({
      activationCode: 'cmact_1234',
      password: 'twelve-chars',
    })
  })
})
