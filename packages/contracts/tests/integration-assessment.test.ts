import { describe, expect, it } from 'vitest'
import { isHisOperationCallableFromCodeExecution } from '@clinmesh/contracts/agent-capabilities'
import { getHisOperation, matchHisOperation } from '@clinmesh/contracts/his-operations'
import {
  CAPABILITY_PORT_KEYS,
  INTEGRATION_ACCESS_LEVELS,
  INTEGRATION_ACCESS_LEVEL_TO_CAPABILITY_ACCESS_LEVEL,
  confirmIntegrationAssessmentInputSchema,
  createDefaultIntegrationAssessmentChecklist,
  integrationAssessmentChecklistSchema,
  integrationAssessmentStateResponseSchema,
  probeIntegrationEndpointInputSchema,
  proposeIntegrationAssessmentInputSchema,
} from '@clinmesh/contracts/integration-assessment'

describe('integration assessment checklist contracts', () => {
  it('builds a valid default checklist covering all 11 narrow capability ports', () => {
    const checklist = createDefaultIntegrationAssessmentChecklist({
      hospitalId: 'hosp-cardio-pilot',
      hospitalNameZh: '示例心血管试点医院',
      pilotScope: 'P-01',
    })

    const parsed = integrationAssessmentChecklistSchema.parse(checklist)
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.ports).toHaveLength(CAPABILITY_PORT_KEYS.length)
    expect(parsed.ports.map(port => port.portKey)).toEqual([...CAPABILITY_PORT_KEYS])
    expect(INTEGRATION_ACCESS_LEVELS).toEqual(['L0.5', 'L1', 'L2', 'L3'])
    expect(INTEGRATION_ACCESS_LEVEL_TO_CAPABILITY_ACCESS_LEVEL).toEqual({
      'L0.5': 'L0.5-upload',
      L1: 'L1-readonly',
      L2: 'L2-context-launch',
      L3: 'L3-controlled-write',
    })
  })

  it('rejects checklists with missing or duplicated capability ports', () => {
    const baseline = createDefaultIntegrationAssessmentChecklist()
    const missingOne = {
      ...baseline,
      ports: baseline.ports.slice(0, -1),
    }
    expect(integrationAssessmentChecklistSchema.safeParse(missingOne).success).toBe(false)

    const duplicated = {
      ...baseline,
      ports: [...baseline.ports.slice(0, -1), baseline.ports[0]!],
    }
    expect(integrationAssessmentChecklistSchema.safeParse(duplicated).success).toBe(false)
  })

  it('enforces clock skew <= 5s consistency, launch signature invariants, and protocol adaptation placement', () => {
    const baseline = createDefaultIntegrationAssessmentChecklist()

    expect(integrationAssessmentChecklistSchema.safeParse({
      ...baseline,
      clockSync: {
        ntpSynced: true,
        maxClockSkewSeconds: 6,
        meetsLaunchSkewBudget: true,
      },
    }).success).toBe(false)

    expect(integrationAssessmentChecklistSchema.safeParse({
      ...baseline,
      launchSignature: {
        mode: 'asymmetric',
        algorithm: 'HS256',
        jwksOrPublicKeyDelivery: 'jwks-url',
        supportsKidRotation: true,
        embedMode: 'new-tab',
      },
    }).success).toBe(false)

    expect(integrationAssessmentChecklistSchema.safeParse({
      ...baseline,
      launchSignature: {
        mode: 'asymmetric',
        algorithm: 'ES256',
        jwksOrPublicKeyDelivery: 'jwks-url',
        supportsKidRotation: true,
        embedMode: 'iframe-https-partitioned',
      },
    }).success).toBe(true)

    expect(integrationAssessmentChecklistSchema.safeParse({
      ...baseline,
      ports: baseline.ports.map((port, idx) => idx === 0
        ? {
            ...port,
            protocolAdaptation: {
              required: true,
              sourceProtocols: ['hl7-v2'],
              adapterPlacement: 'none',
            },
          }
        : port),
    }).success).toBe(false)
  })

  it('validates propose partial updates, confirm input, and strict read-only probe input', () => {
    expect(proposeIntegrationAssessmentInputSchema.safeParse({}).success).toBe(false)
    expect(proposeIntegrationAssessmentInputSchema.safeParse({
      hospitalId: 'hosp-01',
      ports: [
        { portKey: 'diagnostic-report-feed', accessLevel: 'L1', supportsIdBackfill: 'yes', expectedLatencyMs: 1200 },
      ],
    }).success).toBe(true)
    expect(proposeIntegrationAssessmentInputSchema.safeParse({
      ports: [
        { portKey: 'diagnostic-report-feed', accessLevel: 'L1' },
        { portKey: 'diagnostic-report-feed', accessLevel: 'L2' },
      ],
    }).success).toBe(false)

    expect(confirmIntegrationAssessmentInputSchema.safeParse({ expectedDraftRevision: 0 }).success).toBe(false)
    expect(confirmIntegrationAssessmentInputSchema.safeParse({
      expectedDraftRevision: 2,
      confirmationNoteZh: '信息科复核完成',
    }).success).toBe(true)

    expect(probeIntegrationEndpointInputSchema.parse({ endpoint: 'lis-readonly' })).toEqual({
      endpoint: 'lis-readonly',
      method: 'GET',
      timeoutMs: 5_000,
    })
    expect(probeIntegrationEndpointInputSchema.safeParse({
      endpoint: 'lis-readonly',
      method: 'HEAD',
      readOnlyPath: '/metadata',
      portKey: 'diagnostic-report-feed',
    }).success).toBe(true)
    // Reject write methods, request bodies, path traversal, and sensitive query keys
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', method: 'POST' }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', method: 'DELETE' }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', body: { bad: true } }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', readOnlyPath: '/../secret' }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', readOnlyPath: '//evil.example/x' }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({ endpoint: 'lis', readOnlyPath: 'http://evil.example/x' }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({
      endpoint: 'lis',
      readOnlyQuery: { api_key: 'secret' },
    }).success).toBe(false)
    expect(probeIntegrationEndpointInputSchema.safeParse({
      endpoint: 'lis',
      readOnlyQuery: { _count: '0' },
    }).success).toBe(true)

    expect(integrationAssessmentStateResponseSchema.safeParse({
      workspaceId: 'workspace-demo',
      worldMode: 'sandbox',
      draft: null,
      confirmed: null,
      hasUnconfirmedDraftChanges: false,
      allowedProbeEndpoints: [],
    }).success).toBe(true)
  })

  it('registers all 4 integration assessment operations in hisOperationCatalog with exact modes, risks, and identities', () => {
    const readOp = getHisOperation('admin.integration-assessment.read')
    expect(readOp).toMatchObject({
      cliPath: ['admin', 'integration-assessment', 'get'],
      http: { method: 'GET', path: '/api/his/v1/admin/integration-assessment' },
      identities: ['agent', 'human'],
      mode: 'query',
      ownerModule: 'data-governance',
      risk: 'read',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(isHisOperationCallableFromCodeExecution(readOp)).toBe(true)

    const proposeOp = getHisOperation('admin.integration-assessment.propose')
    expect(proposeOp).toMatchObject({
      cliPath: ['admin', 'integration-assessment', 'propose'],
      http: { method: 'POST', path: '/api/his/v1/admin/integration-assessment/proposals' },
      identities: ['agent', 'human'],
      mode: 'propose',
      ownerModule: 'data-governance',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(isHisOperationCallableFromCodeExecution(proposeOp)).toBe(false)

    const probeOp = getHisOperation('admin.integration-assessment.probe')
    expect(probeOp).toMatchObject({
      cliPath: ['admin', 'integration-assessment', 'probe'],
      http: { method: 'POST', path: '/api/his/v1/admin/integration-assessment/probe' },
      identities: ['agent', 'human'],
      mode: 'propose',
      ownerModule: 'data-governance',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(isHisOperationCallableFromCodeExecution(probeOp)).toBe(false)

    const confirmOp = getHisOperation('admin.integration-assessment.confirm')
    expect(confirmOp).toMatchObject({
      cliPath: ['admin', 'integration-assessment', 'confirm'],
      http: { method: 'POST', path: '/api/his/v1/admin/integration-assessment/actions/confirm' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'data-governance',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    expect(isHisOperationCallableFromCodeExecution(confirmOp)).toBe(false)

    expect(matchHisOperation('GET', '/api/his/v1/admin/integration-assessment')?.id).toBe('admin.integration-assessment.read')
    expect(matchHisOperation('POST', '/api/his/v1/admin/integration-assessment/proposals')?.id).toBe('admin.integration-assessment.propose')
    expect(matchHisOperation('POST', '/api/his/v1/admin/integration-assessment/probe')?.id).toBe('admin.integration-assessment.probe')
    expect(matchHisOperation('POST', '/api/his/v1/admin/integration-assessment/actions/confirm')?.id).toBe('admin.integration-assessment.confirm')
  })
})
