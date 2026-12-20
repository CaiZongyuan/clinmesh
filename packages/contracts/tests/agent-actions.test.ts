import { describe, expect, it } from 'vitest'
import {
  agentCapabilityContextSchema,
  agentCapabilityGrantSchema,
  agentGrantOperationAccessKindSchema,
  createAgentCapabilityGrantInputSchema,
} from '@clinmesh/contracts/agent'
import {
  agentActionApproveInputSchema,
  agentActionListQuerySchema,
  agentActionProposeInputSchema,
  agentActionRejectInputSchema,
  agentWriteApprovalUpdateInputSchema,
} from '@clinmesh/contracts/agent-actions'
import {
  getHisOperation,
  hisOperationCatalog,
  isTier2ProposableOperation,
  listTier2ProposableOperations,
} from '@clinmesh/contracts/his-operations'
import { clinicalDocumentOperationIds } from '../src/his-operations-runtime.ts'
import {
  agentWriteApprovalConfigSchema,
  agentWriteApprovalModeSchema,
  capabilityMatrixResponseSchema,
} from '@clinmesh/contracts/runtime-assembly'

describe('Tier-2 agent action proposals & approval settings contracts', () => {
  it('registers all 6 agent-action and agent-write-approval operations with exact modes, risks, and identities', () => {
    expect(getHisOperation('agent-action.propose')).toMatchObject({
      cliPath: ['agent-action', 'propose'],
      handlerOwner: 'AgentActionProposalService',
      http: { method: 'POST', path: '/api/his/v1/agent-actions/proposals' },
      identities: ['agent'],
      mode: 'propose',
      ownerModule: 'kernel',
      requirements: { expectedVersions: true, idempotency: 'required' },
      risk: 'write',
      skill: 'clinmesh-shared',
      worlds: ['sandbox', 'live'],
    })
    expect(getHisOperation('agent-action.list')).toMatchObject({
      cliPath: ['agent-action', 'list'],
      handlerOwner: 'AgentActionProposalService',
      http: { method: 'GET', path: '/api/his/v1/agent-actions/proposals' },
      identities: ['agent', 'human'],
      mode: 'query',
      ownerModule: 'kernel',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'read',
      skill: 'clinmesh-shared',
      worlds: ['sandbox', 'live'],
    })
    expect(getHisOperation('agent-action.approve')).toMatchObject({
      cliPath: ['agent-action', 'approve'],
      handlerOwner: 'AgentActionProposalService',
      http: { method: 'POST', path: '/api/his/v1/agent-actions/proposals/actions/approve' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'kernel',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      skill: 'clinmesh-shared',
      worlds: ['sandbox', 'live'],
    })
    expect(getHisOperation('agent-action.reject')).toMatchObject({
      cliPath: ['agent-action', 'reject'],
      handlerOwner: 'AgentActionProposalService',
      http: { method: 'POST', path: '/api/his/v1/agent-actions/proposals/:proposalId/actions/reject' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'kernel',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      skill: 'clinmesh-shared',
      worlds: ['sandbox', 'live'],
    })
    expect(getHisOperation('agent-write-approval.read')).toMatchObject({
      cliPath: ['admin', 'agent-write-approval', 'get'],
      handlerOwner: 'DataGovernanceService',
      http: { method: 'GET', path: '/api/his/v1/admin/agent-write-approval' },
      identities: ['human'],
      mode: 'query',
      ownerModule: 'data-governance',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'read',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(getHisOperation('agent-write-approval.update')).toMatchObject({
      cliPath: ['admin', 'agent-write-approval', 'update'],
      handlerOwner: 'DataGovernanceService',
      http: { method: 'PUT', path: '/api/his/v1/admin/agent-write-approval' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'data-governance',
      requirements: { expectedVersions: true, idempotency: 'required' },
      risk: 'high-risk-write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
  })

  it('derives Tier-2 proposable operations strictly from catalog while excluding high-risk-write, sign.cancel, meta ops, and human-only blacklisted ops', () => {
    const proposable = listTier2ProposableOperations()
    const ids = new Set(proposable.map(op => op.id))
    expect(ids.size).toBe(22)
    expect(ids.has('encounter.consultation.ask')).toBe(true)
    expect(ids.has('inbound.backfill.trigger')).toBe(true)
    expect(ids.has('inbound.dead-letter.retry')).toBe(true)
    expect(ids.has('inpatient.material-estimate.request')).toBe(true)
    expect(ids.has('laboratory-request.retry-generation')).toBe(true)

    for (const forbidden of [
      clinicalDocumentOperationIds.cancelSign,
      'agent-action.propose',
      'agent-action.list',
      'agent-action.approve',
      'agent-action.reject',
      'agent-write-approval.read',
      'agent-write-approval.update',
      'encounter.diagnosis.confirm',
      'encounter.prescription.issue',
      'longitudinal.closure.claim-orphan',
      'longitudinal.closure.return-visit',
      'longitudinal.closure.abnormal-followup',
      'longitudinal.closure.issue-external',
      'longitudinal.work-item.claim',
      'longitudinal.work-item.record-contact',
      'longitudinal.work-item.escalate',
      'longitudinal.work-item.resolve',
      'inbound.dead-letter.discard',
      'outpatient.case.direct-intake',
      'evidence.external-report.ingest',
      'admin.integration-assessment.confirm',
      'patient.search',
    ]) {
      expect(isTier2ProposableOperation(getHisOperation(forbidden)), forbidden).toBe(false)
      expect(ids.has(forbidden), forbidden).toBe(false)
    }

    for (const op of hisOperationCatalog) {
      if (op.risk === 'high-risk-write') {
        expect(isTier2ProposableOperation(op), op.id).toBe(false)
      }
    }
  })

  it('validates proposeOperationIds on Agent Capability Grant contracts and rejects invoke/propose overlap', () => {
    expect(agentGrantOperationAccessKindSchema.parse('invoke')).toBe('invoke')
    expect(agentGrantOperationAccessKindSchema.parse('propose')).toBe('propose')
    expect(agentGrantOperationAccessKindSchema.safeParse('read').success).toBe(false)

    const valid = createAgentCapabilityGrantInputSchema.parse({
      agentClientId: '11111111-1111-4111-8111-111111111111',
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['encounter.consultation.ask', 'laboratory-request.retry-generation'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      ttlSeconds: 3_600,
    })
    expect(valid.proposeOperationIds).toEqual([
      'encounter.consultation.ask',
      'laboratory-request.retry-generation',
    ])

    const overlapped = createAgentCapabilityGrantInputSchema.safeParse({
      agentClientId: '11111111-1111-4111-8111-111111111111',
      operationIds: ['encounter.consultation.ask'],
      proposeOperationIds: ['encounter.consultation.ask'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      ttlSeconds: 3_600,
    })
    expect(overlapped.success).toBe(false)

    expect(agentCapabilityGrantSchema.parse({
      agentClientId: '11111111-1111-4111-8111-111111111111',
      expiresAt: '2026-12-09T01:00:00.000Z',
      grantId: '22222222-2222-4222-8222-222222222222',
      operationIds: ['agent-action.propose'],
      proposeOperationIds: ['inbound.backfill.trigger'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
      token: `cma_${'a'.repeat(40)}`,
    }).proposeOperationIds).toEqual(['inbound.backfill.trigger'])

    expect(agentCapabilityContextSchema.parse({
      actor: {
        actorId: 'agent-actor-1',
        epoch: 'epoch-1',
        locationId: 'location-admin',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-admin',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      agent: {
        agentClientId: '11111111-1111-4111-8111-111111111111',
        name: 'Ops agent',
      },
      grant: {
        expiresAt: '2026-12-09T01:00:00.000Z',
        grantId: '22222222-2222-4222-8222-222222222222',
        operationIds: ['agent-action.propose'],
        proposeOperationIds: ['inbound.backfill.trigger'],
        policyVersion: 1,
        purpose: 'assist',
      },
      purpose: 'assist',
      worldMode: 'live',
    }).grant.proposeOperationIds).toEqual(['inbound.backfill.trigger'])
  })

  it('validates proposal input/query/decision schemas and approval config schemas', () => {
    expect(agentWriteApprovalModeSchema.parse('per-item')).toBe('per-item')
    expect(agentWriteApprovalModeSchema.parse('batch')).toBe('batch')
    expect(agentWriteApprovalModeSchema.parse('auto')).toBe('auto')
    expect(agentWriteApprovalConfigSchema.parse({
      operations: { 'inbound.backfill.trigger': 'batch' },
    }).operations['inbound.backfill.trigger']).toBe('batch')

    expect(agentActionProposeInputSchema.safeParse({
      operationId: 'inbound.backfill.trigger',
      input: { sourceKey: 'patient-encounter-feed', fromCursor: '1', toCursor: '2', reason: 'gap' },
      rationale: '回补缺口',
      subjectKind: 'outpatient',
    }).success).toBe(false)

    expect(agentActionListQuerySchema.parse({
      status: 'pending',
      nonPatientOnly: 'true',
      limit: '25',
    })).toEqual({
      status: 'pending',
      nonPatientOnly: true,
      limit: 25,
      offset: 0,
    })

    expect(agentActionApproveInputSchema.safeParse({
      proposalIds: [
        '33333333-3333-4333-8333-333333333333',
        '33333333-3333-4333-8333-333333333333',
      ],
    }).success).toBe(false)

    expect(agentActionRejectInputSchema.parse({
      proposalId: '33333333-3333-4333-8333-333333333333',
      decisionNote: '暂不需要',
    }).proposalId).toBe('33333333-3333-4333-8333-333333333333')

    expect(agentWriteApprovalUpdateInputSchema.parse({
      expectedAssemblyVersion: '2026-12-09T00:00:00.000Z',
      operations: { 'inbound.backfill.trigger': 'auto' },
    }).operations['inbound.backfill.trigger']).toBe('auto')

    expect(capabilityMatrixResponseSchema.shape.agentWriteApproval.parse(undefined)).toEqual([])
  })
})
