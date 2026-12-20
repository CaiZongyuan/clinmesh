import { describe, expect, it } from 'vitest'
import {
  careTeamAssignmentSchema,
  careTeamAssignmentStatusSchema,
  careTeamRoleSchema,
  careTeamSourceKindSchema,
  careTeamSubjectKindSchema,
  listCareTeamAssignmentsQuerySchema,
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamInputSchema,
  transferCareTeamRequestSchema,
} from '../src/care-team.ts'
import {
  getHisOperation,
  isHumanOnlyNoAgentGrantOperation,
} from '../src/his-operations.ts'

describe('care-team contracts and hisOperationCatalog registration', () => {
  it('exposes exact D2 subjectKind, teamRole, status, and sourceKind enums', () => {
    expect(careTeamSubjectKindSchema.options).toEqual([
      'outpatient',
      'inpatient',
      'patient',
      'care-plan',
      'diagnostic-closure',
    ])
    expect(careTeamRoleSchema.options).toEqual([
      'outpatient-attending',
      'inpatient-attending',
      'followup-nurse',
      'backup-doctor',
      'consultant',
      'unit-pool',
    ])
    expect(careTeamAssignmentStatusSchema.options).toEqual([
      'active',
      'handed-off-readonly',
      'completed',
      'ended',
    ])
    expect(careTeamSourceKindSchema.options).toEqual([
      'registration',
      'direct-intake',
      'outpatient-claim',
      'inpatient-admission',
      'inpatient-transfer',
      'inpatient-discharge',
      'manual-transfer',
      'escalation-takeover',
      'discharge-handoff',
      'consult-request',
      'external-sync',
      'diagnostic-closure-open',
      'orphan-claim',
      'care-plan-activation',
      'followup-claim',
      'escalation-pool',
    ])
  })

  it('validates care-team.list query and care-team.transfer input strictly', () => {
    expect(listCareTeamAssignmentsQuerySchema.parse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
    })).toEqual({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
    })
    expect(listCareTeamAssignmentsQuerySchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      status: 'active',
    }).success).toBe(true)
    expect(listCareTeamAssignmentsQuerySchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: '',
    }).success).toBe(false)

    const transferInput = transferCareTeamInputSchema.parse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      expectedAssignmentId: 'assign-1',
      targetPractitionerRoleId: 'pr-doc-2',
      reason: '科室交班',
    })
    expect(transferCareTeamRequestSchema.parse({ input: transferInput })).toEqual({
      input: transferInput,
    })
    // W3 不提供住院转交
    expect(transferCareTeamInputSchema.safeParse({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      expectedAssignmentId: 'assign-1',
      targetPractitionerRoleId: 'pr-doc-2',
    }).success).toBe(false)
    // 缺少并发校验字段 expectedAssignmentId 被拒
    expect(transferCareTeamInputSchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      targetPractitionerRoleId: 'pr-doc-2',
    }).success).toBe(false)
    // 禁止附加未知字段
    expect(transferCareTeamInputSchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      expectedAssignmentId: 'assign-1',
      targetPractitionerRoleId: 'pr-doc-2',
      actorId: 'forged',
    }).success).toBe(false)

    expect(careTeamAssignmentSchema.safeParse({
      assignmentId: 'assign-1',
      patientId: 'pat-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      teamRole: 'outpatient-attending',
      organizationId: 'dept-cardio',
      locationId: null,
      practitionerRoleId: 'pr-doc-1',
      status: 'handed-off-readonly',
      readonlyUntil: '2026-12-12T08:00:00.000Z',
      sourceKind: 'outpatient-claim',
      sourceReference: 'Encounter/enc-1',
      transferredFromPractitionerRoleId: null,
      assignedByActorId: 'actor-outpatient-doctor',
      assignedAt: '2026-12-09T08:00:00.000Z',
      endedAt: '2026-12-09T08:00:00.000Z',
    }).success).toBe(true)

    const longitudinalSamples = [
      { subjectKind: 'diagnostic-closure', subjectId: 'closure-1', teamRole: 'outpatient-attending', practitionerRoleId: 'pr-doc-1', sourceKind: 'diagnostic-closure-open' },
      { subjectKind: 'diagnostic-closure', subjectId: 'closure-2', teamRole: 'outpatient-attending', practitionerRoleId: 'pr-doc-1', sourceKind: 'orphan-claim' },
      { subjectKind: 'care-plan', subjectId: 'plan-1', teamRole: 'followup-nurse', practitionerRoleId: 'pr-nurse-1', sourceKind: 'care-plan-activation' },
      { subjectKind: 'care-plan', subjectId: 'plan-1', teamRole: 'followup-nurse', practitionerRoleId: 'pr-nurse-2', sourceKind: 'followup-claim' },
      { subjectKind: 'diagnostic-closure', subjectId: 'closure-1', teamRole: 'unit-pool', practitionerRoleId: null, sourceKind: 'escalation-pool' },
    ] as const
    for (const [index, sample] of longitudinalSamples.entries()) {
      expect(listCareTeamAssignmentsResponseSchema.safeParse({
        subjectKind: sample.subjectKind,
        subjectId: sample.subjectId,
        assignments: [
          {
            assignmentId: `assign-long-${index}`,
            patientId: 'pat-1',
            subjectKind: sample.subjectKind,
            subjectId: sample.subjectId,
            teamRole: sample.teamRole,
            organizationId: 'dept-cardio',
            locationId: null,
            practitionerRoleId: sample.practitionerRoleId,
            status: 'active',
            readonlyUntil: null,
            sourceKind: sample.sourceKind,
            sourceReference: null,
            transferredFromPractitionerRoleId: null,
            assignedByActorId: 'actor-outpatient-doctor',
            assignedAt: '2026-12-09T08:00:00.000Z',
            endedAt: null,
          },
        ],
      }).success).toBe(true)
    }
    expect(careTeamSourceKindSchema.safeParse('unknown-source').success).toBe(false)
  })

  it('registers care-team.list and care-team.transfer with exact catalog policies', () => {
    const listOp = getHisOperation('care-team.list')
    expect(listOp).toMatchObject({
      id: 'care-team.list',
      cliPath: ['care-team', 'list'],
      mode: 'query',
      risk: 'read',
      identities: ['agent', 'human'],
      roles: ['outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'followup-nurse'],
      ownerModule: 'identity',
      handlerOwner: 'IdentityService',
      skill: 'clinmesh-doctor',
      worlds: ['sandbox', 'live'],
      requirements: { expectedVersions: false, idempotency: 'none' },
      http: { method: 'GET', path: '/api/his/v1/care-team/assignments' },
    })

    const transferOp = getHisOperation('care-team.transfer')
    expect(transferOp).toMatchObject({
      id: 'care-team.transfer',
      commandOperation: 'care-team.transfer',
      cliPath: ['care-team', 'transfer'],
      mode: 'command',
      risk: 'high-risk-write',
      identities: ['human'],
      roles: ['outpatient-doctor'],
      ownerModule: 'identity',
      handlerOwner: 'IdentityService',
      skill: 'clinmesh-doctor',
      worlds: ['sandbox', 'live'],
      requirements: { expectedVersions: false, idempotency: 'required' },
      http: { method: 'POST', path: '/api/his/v1/care-team/actions/transfer' },
    })
    expect(isHumanOnlyNoAgentGrantOperation('care-team.transfer')).toBe(true)
    expect(transferOp.http.encodeBody?.({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      expectedAssignmentId: 'assign-1',
      targetPractitionerRoleId: 'pr-doc-2',
    })).toEqual({
      input: {
        subjectKind: 'outpatient',
        subjectId: 'case-1',
        expectedAssignmentId: 'assign-1',
        targetPractitionerRoleId: 'pr-doc-2',
      },
    })
  })
})
