import { describe, expect, it } from 'vitest'
import {
  agentCapabilityContextSchema,
  agentCapabilityGrantPurposeSchema,
  agentCapabilityGrantSchema,
  agentCapabilityGrantViewSchema,
  createAgentCapabilityGrantInputSchema,
} from '@clinmesh/contracts/agent'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'

const agentClientId = '11111111-1111-4111-8111-111111111111'
const grantId = '22222222-2222-4222-8222-222222222222'

describe('Agent Capability Grant contracts', () => {
  it('accepts assist and evaluation purposes and rejects unknown purposes', () => {
    expect(agentCapabilityGrantPurposeSchema.parse('assist')).toBe('assist')
    expect(agentCapabilityGrantPurposeSchema.parse('evaluation')).toBe('evaluation')
    expect(agentCapabilityGrantPurposeSchema.safeParse('admin').success).toBe(false)
  })

  it('defaults createAgentCapabilityGrantInputSchema purpose to assist and accepts evaluation', () => {
    const base = {
      agentClientId,
      operationIds: ['patient.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      ttlSeconds: 3_600,
    }
    expect(createAgentCapabilityGrantInputSchema.parse(base)).toEqual({
      ...base,
      purpose: 'assist',
    })
    expect(createAgentCapabilityGrantInputSchema.parse({
      ...base,
      purpose: 'evaluation',
    })).toEqual({
      ...base,
      purpose: 'evaluation',
    })
    expect(createAgentCapabilityGrantInputSchema.safeParse({
      ...base,
      purpose: 'invalid',
    }).success).toBe(false)
  })

  it('requires purpose on grant creation, grant view, and agent capability context responses', () => {
    const createdBase = {
      agentClientId,
      expiresAt: '2026-12-07T01:00:00.000Z',
      grantId,
      operationIds: ['patient.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      token: `cma_${'a'.repeat(40)}`,
    }
    expect(agentCapabilityGrantSchema.safeParse(createdBase).success).toBe(false)
    expect(agentCapabilityGrantSchema.parse({ ...createdBase, purpose: 'evaluation' }).purpose).toBe('evaluation')

    const viewBase = {
      agentClientId,
      createdAt: '2026-12-07T00:00:00.000Z',
      expiresAt: '2026-12-07T01:00:00.000Z',
      grantId,
      operationIds: ['patient.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      revokedAt: null,
      status: 'active' as const,
    }
    expect(agentCapabilityGrantViewSchema.safeParse(viewBase).success).toBe(false)
    expect(agentCapabilityGrantViewSchema.parse({ ...viewBase, purpose: 'assist' }).purpose).toBe('assist')

    const contextBase = {
      actor: {
        actorId: 'agent-actor-1',
        epoch: 'epoch-1',
        locationId: 'location-outpatient-doctor',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor' as const,
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      agent: {
        agentClientId,
        name: 'Synthetic agent',
      },
      grant: {
        expiresAt: '2026-12-07T01:00:00.000Z',
        grantId,
        operationIds: ['patient.search'],
        policyVersion: 1,
      },
    }
    expect(agentCapabilityContextSchema.safeParse(contextBase).success).toBe(false)
    expect(agentCapabilityContextSchema.safeParse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'evaluation' },
    }).success).toBe(false)
    expect(agentCapabilityContextSchema.safeParse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'evaluation' },
      purpose: 'evaluation',
    }).success).toBe(false)
    expect(agentCapabilityContextSchema.safeParse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'evaluation' },
      purpose: 'assist',
      worldMode: 'sandbox',
    }).success).toBe(false)
    expect(agentCapabilityContextSchema.safeParse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'evaluation' },
      purpose: 'evaluation',
      worldMode: 'staging',
    }).success).toBe(false)
    const parsedContext = agentCapabilityContextSchema.parse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'evaluation' },
      purpose: 'evaluation',
      worldMode: 'sandbox',
    })
    expect(parsedContext.grant.purpose).toBe('evaluation')
    expect(parsedContext.purpose).toBe('evaluation')
    expect(parsedContext.worldMode).toBe('sandbox')
    expect(agentCapabilityContextSchema.parse({
      ...contextBase,
      grant: { ...contextBase.grant, purpose: 'assist' },
      purpose: 'assist',
      worldMode: 'live',
    })).toMatchObject({ purpose: 'assist', worldMode: 'live' })
  })

  it('supports optional UUID agentGrantId and delegation trace fields on commandReceiptLookupSchema', () => {
    const humanReceipt = {
      idempotencyKey: 'receipt-key-001',
      operationId: 'patient.create',
      status: 'completed' as const,
    }
    expect(commandReceiptLookupSchema.parse(humanReceipt)).toEqual(humanReceipt)
    expect(commandReceiptLookupSchema.parse({
      ...humanReceipt,
      agentGrantId: grantId,
    })).toEqual({
      ...humanReceipt,
      agentGrantId: grantId,
    })
    expect(commandReceiptLookupSchema.parse({
      ...humanReceipt,
      delegatedSessionId: 'session-doctor-001',
      delegatingActorId: 'actor-outpatient-doctor',
    })).toEqual({
      ...humanReceipt,
      delegatedSessionId: 'session-doctor-001',
      delegatingActorId: 'actor-outpatient-doctor',
    })
    expect(commandReceiptLookupSchema.safeParse({
      ...humanReceipt,
      agentGrantId: 'not-a-uuid',
    }).success).toBe(false)
    expect(commandReceiptLookupSchema.safeParse({
      ...humanReceipt,
      delegatingActorId: '',
    }).success).toBe(false)
    expect(commandReceiptLookupSchema.safeParse({
      ...humanReceipt,
      delegatedSessionId: '',
    }).success).toBe(false)
  })
})
