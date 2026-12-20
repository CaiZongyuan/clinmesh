import { describe, expect, it } from 'vitest'
import {
  classifyHisOperationPermission,
  isHardBlacklistedHisOperation,
  isHisOperationCallableFromCodeExecution,
} from '../src/agent-capabilities.ts'
import {
  getHisOperation,
  isHumanOnlyNoAgentGrantOperation,
  matchHisOperation,
} from '../src/his-operations.ts'
import {
  DEFAULT_BACKGROUND_MODEL_USAGE_FEATURES,
  DEFAULT_BACKGROUND_SHARE_PERCENT,
  defaultModelUsageFeaturePriority,
  modelUsageControlCodeSchema,
  modelUsageControlSchema,
  modelUsageControlUpdateSchema,
  modelUsageFeatureQuotaItemSchema,
  modelUsageFeatureQuotaUpdateInputSchema,
  modelUsageFeatureQuotasResponseSchema,
  modelUsageFeatureSchema,
  modelUsagePolicyConfigSchema,
  modelUsagePrioritySchema,
  modelUsageUrgencySchema,
} from '../src/model-usage.ts'

describe('W4-5 model usage feature quota contracts', () => {
  it('registers the 5 new background features with background default priority and preserves 21 existing interactive features', () => {
    const newBackgroundFeatures = [
      'previsit_intake',
      'followup_agent',
      'clinical_digest',
      'background_draft',
      'external_document_extraction',
    ] as const

    expect(modelUsageFeatureSchema.options).toHaveLength(27)
    expect(modelUsageFeatureSchema.options).toContain('previsit_patient')
    expect([...DEFAULT_BACKGROUND_MODEL_USAGE_FEATURES]).toEqual([...newBackgroundFeatures])
    expect(DEFAULT_BACKGROUND_SHARE_PERCENT).toBe(50)
    expect(modelUsagePrioritySchema.options).toEqual(['interactive', 'background'])
    expect(modelUsageUrgencySchema.options).toEqual(['urgent', 'routine'])

    for (const feature of modelUsageFeatureSchema.options) {
      const expected = (newBackgroundFeatures as readonly string[]).includes(feature) ? 'background' : 'interactive'
      expect(defaultModelUsageFeaturePriority(feature), feature).toBe(expected)
    }
  })

  it('adds MODEL_CONCURRENCY_LIMIT and MODEL_BACKGROUND_SHARE_LIMIT and extends control/rejection schemas backward-compatibly', () => {
    expect(modelUsageControlCodeSchema.options).toContain('MODEL_CONCURRENCY_LIMIT')
    expect(modelUsageControlCodeSchema.options).toContain('MODEL_BACKGROUND_SHARE_LIMIT')

    expect(modelUsagePolicyConfigSchema.parse({ enabled: true, requests: 10, automaticRetries: true })).toMatchObject({
      enabled: true,
      requests: 10,
      automaticRetries: true,
    })
    expect(modelUsagePolicyConfigSchema.parse({
      enabled: true,
      requests: 10,
      automaticRetries: true,
      backgroundSharePercent: 30,
    }).backgroundSharePercent).toBe(30)
    expect(modelUsagePolicyConfigSchema.safeParse({ backgroundSharePercent: 101 }).success).toBe(false)
    expect(modelUsagePolicyConfigSchema.safeParse({ backgroundSharePercent: -1 }).success).toBe(false)
    expect(modelUsagePolicyConfigSchema.safeParse({ backgroundSharePercent: 50.5 }).success).toBe(false)

    expect(modelUsageControlUpdateSchema.safeParse({
      expectedVersion: 1,
      enabled: true,
      requests: 10,
      automaticRetries: true,
      backgroundSharePercent: 40,
    }).success).toBe(true)
    expect(modelUsageControlUpdateSchema.safeParse({
      expectedVersion: 1,
      enabled: true,
      requests: 10,
      automaticRetries: true,
      backgroundSharePercent: 101,
    }).success).toBe(false)

    // Backward compatibility with persisted receipts that predate backgroundSharePercent and lastRejection.feature
    const legacyControl = modelUsageControlSchema.parse({
      workspace: {
        enabled: true,
        requests: 10,
        automaticRetries: true,
        version: 1,
        requestsStartedAt: null,
        used: 0,
        reserved: 0,
        remaining: 10,
        tokens: null,
        tokensStartedAt: null,
        tokensUsed: 0,
        tokensReserved: 0,
        tokensRemaining: null,
        cny: null,
        cnyStartedAt: null,
        cnyUsed: 0,
        cnyReserved: 0,
        cnyRemaining: null,
        tokensUnknownReservations: 0,
        cnyUnknownReservations: 0,
      },
      deployment: null,
      effective: { enabled: true, automaticRetries: true },
      waiting: 0,
      inFlight: 0,
      lastRejection: {
        code: 'MODEL_REQUEST_LIMIT',
        scope: 'workspace',
        at: '2026-12-09T09:00:00.000Z',
        dimension: 'requests',
        remaining: 0,
        required: 1,
      },
    })
    expect(legacyControl.workspace.backgroundSharePercent).toBe(50)
    expect(legacyControl.lastRejection?.feature).toBeNull()

    const featureRejection = modelUsageControlSchema.parse({
      ...legacyControl,
      lastRejection: {
        code: 'MODEL_CONCURRENCY_LIMIT',
        scope: 'feature',
        feature: 'clinical_digest',
        at: '2026-12-09T09:05:00.000Z',
        dimension: 'concurrency',
        remaining: 0,
        required: 1,
      },
    })
    expect(featureRejection.lastRejection).toMatchObject({
      code: 'MODEL_CONCURRENCY_LIMIT',
      scope: 'feature',
      feature: 'clinical_digest',
      dimension: 'concurrency',
    })
  })

  it('validates feature quota input/output schemas and registers human-only administrator catalog operations', () => {
    expect(modelUsageFeatureQuotaUpdateInputSchema.safeParse({
      feature: 'clinical_digest',
      expectedVersion: 0,
      priority: 'background',
      enabled: true,
      requests: 10,
      tokens: 1000,
      cny: 1.5,
      concurrencyLimit: 2,
    }).success).toBe(true)
    expect(modelUsageFeatureQuotaUpdateInputSchema.safeParse({
      feature: 'clinical_digest',
      expectedVersion: 0,
      concurrencyLimit: 0,
    }).success).toBe(false)
    expect(modelUsageFeatureQuotaUpdateInputSchema.safeParse({
      feature: 'clinical_digest',
      expectedVersion: 0,
      concurrencyLimit: 1025,
    }).success).toBe(false)

    const sampleItem = modelUsageFeatureQuotaItemSchema.parse({
      feature: 'clinical_digest',
      configured: false,
      priority: 'background',
      defaultPriority: 'background',
      enabled: true,
      requests: null,
      concurrencyLimit: null,
      version: 0,
      requestsStartedAt: null,
      used: 0,
      reserved: 0,
      remaining: null,
      inFlight: 0,
      tokens: null,
      tokensStartedAt: null,
      tokensUsed: 0,
      tokensReserved: 0,
      tokensRemaining: null,
      tokensUnknownReservations: 0,
      cny: null,
      cnyStartedAt: null,
      cnyUsed: 0,
      cnyReserved: 0,
      cnyRemaining: null,
      cnyUnknownReservations: 0,
    })
    expect(modelUsageFeatureQuotasResponseSchema.parse({
      workspaceId: 'workspace-demo',
      items: [sampleItem],
    }).items).toHaveLength(1)

    const readOp = getHisOperation('admin.model-usage.feature-quotas.read')
    expect(readOp.cliPath).toEqual(['admin', 'model-usage', 'feature-quotas', 'get'])
    expect(readOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/admin/model-usage/feature-quotas' })
    expect(readOp.mode).toBe('query')
    expect(readOp.risk).toBe('read')
    expect(readOp.roles).toEqual(['administrator'])
    expect(readOp.identities).toEqual(['human'])
    expect(readOp.worlds).toEqual(['sandbox', 'live'])
    expect(readOp.ownerModule).toBe('agent-runtime')
    expect(readOp.skill).toBe('clinmesh-administrator')
    expect(readOp.previewable).toBe(false)
    expect(isHumanOnlyNoAgentGrantOperation(readOp.id)).toBe(true)
    expect(isHardBlacklistedHisOperation(readOp)).toBe(true)
    expect(classifyHisOperationPermission(readOp)).toBe('deny')
    expect(isHisOperationCallableFromCodeExecution(readOp)).toBe(false)
    expect(matchHisOperation('GET', '/api/his/v1/admin/model-usage/feature-quotas')?.id).toBe(readOp.id)

    const updateOp = getHisOperation('admin.model-usage.feature-quotas.update')
    expect(updateOp.cliPath).toEqual(['admin', 'model-usage', 'feature-quotas', 'update'])
    expect(updateOp.http).toMatchObject({ method: 'PUT', path: '/api/his/v1/admin/model-usage/feature-quotas/:feature' })
    expect(updateOp.mode).toBe('command')
    expect(updateOp.risk).toBe('write')
    expect(updateOp.roles).toEqual(['administrator'])
    expect(updateOp.identities).toEqual(['human'])
    expect(updateOp.worlds).toEqual(['sandbox', 'live'])
    expect(updateOp.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
    expect(updateOp.ownerModule).toBe('agent-runtime')
    expect(updateOp.skill).toBe('clinmesh-administrator')
    expect(updateOp.previewable).toBe(false)
    expect(isHumanOnlyNoAgentGrantOperation(updateOp.id)).toBe(true)
    expect(isHardBlacklistedHisOperation(updateOp)).toBe(true)
    expect(classifyHisOperationPermission(updateOp)).toBe('deny')
    expect(isHisOperationCallableFromCodeExecution(updateOp)).toBe(false)
    expect(matchHisOperation('PUT', '/api/his/v1/admin/model-usage/feature-quotas/clinical_digest')?.id).toBe(updateOp.id)
    expect(updateOp.http.encodeBody?.({
      feature: 'clinical_digest',
      expectedVersion: 0,
      requests: 5,
      concurrencyLimit: 2,
    })).toEqual({
      expectedVersion: 0,
      requests: 5,
      concurrencyLimit: 2,
    })
  })
})
