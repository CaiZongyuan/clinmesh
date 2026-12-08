import { describe, expect, it } from 'vitest'
import { worldModeSchema as hisWorldModeSchema } from '../src/his.ts'
import {
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  capabilityAccessLevelSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  paymentGatePolicySchema,
  worldModeSchema,
} from '../src/runtime-assembly.ts'

describe('runtime-assembly contracts', () => {
  it('shares the exact worldModeSchema with his contracts and defines canonical capability enums', () => {
    expect(worldModeSchema).toBe(hisWorldModeSchema)
    expect(worldModeSchema.options).toEqual(['sandbox', 'live'])
    expect(CAPABILITY_PORT_KEYS).toHaveLength(11)
    expect(capabilityPortKeySchema.options).toEqual([...CAPABILITY_PORT_KEYS])
    expect(capabilityScopeSchema.options).toEqual(['full-hospital', 'specialist-lite'])
    expect(paymentGatePolicySchema.options).toEqual(['required', 'external', 'waived'])
    expect(capabilityProviderSchema.options).toEqual([...CAPABILITY_PROVIDERS])
    expect(capabilityAccessLevelSchema.options).toEqual([...CAPABILITY_ACCESS_LEVELS])
    expect(DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH).toBe('ClinMesh 内置模块')
    expect(DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH).toBe('未接入')
  })

  it('rejects blank sourceLabelZh and unknown keys in capabilityBindingSchema and capabilityMatrixItemSchema', () => {
    expect(capabilityBindingSchema.safeParse({
      provider: 'internal',
      accessLevel: 'full-internal',
      sourceLabelZh: '   ',
    }).success).toBe(false)

    expect(capabilityBindingSchema.safeParse({
      provider: 'internal',
      accessLevel: 'full-internal',
      sourceLabelZh: 'ClinMesh 内置模块',
      extraKey: true,
    }).success).toBe(false)

    expect(capabilityMatrixItemSchema.safeParse({
      portKey: 'staff-identity',
      provider: 'external-adapter',
      accessLevel: 'L1-readonly',
      readOnly: true,
      sourceLabelZh: '  ',
    }).success).toBe(false)

    expect(capabilityMatrixItemSchema.safeParse({
      portKey: 'staff-identity',
      provider: 'external-adapter',
      accessLevel: 'L1-readonly',
      readOnly: true,
      sourceLabelZh: '医院认证源',
      extraKey: 1,
    }).success).toBe(false)
  })

  it('validates partial capabilityBindings and fixed-length capabilityMatrixResponse', () => {
    const partial = capabilityBindingsSchema.parse({
      'staff-identity': {
        provider: 'external-adapter',
        accessLevel: 'L1-readonly',
        sourceLabelZh: '医院 SSO',
      },
    })
    expect(partial['staff-identity']?.sourceLabelZh).toBe('医院 SSO')

    const items = CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: 'internal' as const,
      accessLevel: 'full-internal' as const,
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    }))
    expect(capabilityMatrixResponseSchema.parse({ items }).items).toHaveLength(CAPABILITY_PORT_KEYS.length)

    expect(capabilityMatrixResponseSchema.safeParse({ items: items.slice(0, -1) }).success).toBe(false)
    expect(capabilityMatrixResponseSchema.safeParse({ items, extra: true }).success).toBe(false)
  })
})
