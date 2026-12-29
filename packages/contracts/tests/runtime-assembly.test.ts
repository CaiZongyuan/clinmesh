import { describe, expect, it } from 'vitest'
import { worldModeSchema as hisWorldModeSchema } from '../src/his.ts'
import {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  CAPABILITY_SYNC_STATUSES,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  assemblyPresetIdSchema,
  capabilityAccessLevelSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  capabilitySyncStatusSchema,
  createDefaultDeploymentPolicy,
  deploymentPolicyKeySchema,
  deploymentPolicySchema,
  getAssemblyPresetDefinition,
  isDeploymentPolicyKeyAllowed,
  launchSignatureModeSchema,
  paymentGatePolicySchema,
  resolveDeploymentPolicy,
  updateDeploymentPolicyRequestSchema,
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
    expect(capabilitySyncStatusSchema.options).toEqual([...CAPABILITY_SYNC_STATUSES])
    expect(capabilityAccessLevelSchema.options).toEqual([...CAPABILITY_ACCESS_LEVELS])
    expect(capabilitySyncStatusSchema.options).toEqual(['ok', 'interrupted'])
    expect(DEPLOYMENT_POLICY_KEYS).toHaveLength(8)
    expect(deploymentPolicyKeySchema.options).toEqual([...DEPLOYMENT_POLICY_KEYS])
    expect(DEPLOYMENT_POLICY_ERROR_CODE).toBe('DEPLOYMENT_POLICY_DISABLED')
    expect(launchSignatureModeSchema.options).toEqual(['asymmetric', 'hmac-degraded', 'disabled'])
    expect(DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH).toBe('ClinMesh 内置模块')
    expect(DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH).toBe('未接入')
  })

  it('produces strict world defaults for the 8 deployment policy items and evaluates per-role export overrides', () => {
    const liveDefaults = createDefaultDeploymentPolicy('live', { isDevelopmentMode: true })
    expect(liveDefaults).toEqual({
      externalLlm: false,
      cloudAndBrowserVoice: false,
      remoteDistribution: false,
      localFileExport: false,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: false,
      byokModelKeys: false,
      localCliCredentials: false,
      externalAgentGrants: false,
    })
    for (const key of DEPLOYMENT_POLICY_KEYS) {
      expect(isDeploymentPolicyKeyAllowed(liveDefaults, key)).toBe(false)
    }

    const sandboxDevDefaults = createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: true })
    expect(sandboxDevDefaults.localCliCredentials).toBe(true)
    for (const key of DEPLOYMENT_POLICY_KEYS) {
      expect(isDeploymentPolicyKeyAllowed(sandboxDevDefaults, key)).toBe(true)
    }

    const sandboxProdDefaults = createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: false })
    expect(sandboxProdDefaults.localCliCredentials).toBe(false)
    expect(sandboxProdDefaults.externalLlm).toBe(true)

    // Missing deploymentPolicy falls back to world defaults.
    expect(resolveDeploymentPolicy(undefined, 'live')).toEqual(liveDefaults)
    expect(resolveDeploymentPolicy(undefined, 'sandbox', { isDevelopmentMode: false })).toEqual(sandboxProdDefaults)

    // Per-role override for localFileExport when global localFileExport is false.
    const roleScopedExportPolicy = deploymentPolicySchema.parse({
      ...liveDefaults,
      localFileExportAllowedRoles: ['outpatient-doctor'],
    })
    expect(isDeploymentPolicyKeyAllowed(roleScopedExportPolicy, 'local-file-export')).toBe(false)
    expect(isDeploymentPolicyKeyAllowed(roleScopedExportPolicy, 'local-file-export', { roleCode: 'outpatient-doctor' })).toBe(true)
    expect(isDeploymentPolicyKeyAllowed(roleScopedExportPolicy, 'local-file-export', { roleCode: 'ward-nurse' })).toBe(false)

    // Empty update request is rejected.
    expect(updateDeploymentPolicyRequestSchema.safeParse({}).success).toBe(false)
    expect(updateDeploymentPolicyRequestSchema.safeParse({ externalLlm: false }).success).toBe(true)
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

    expect(capabilityMatrixItemSchema.parse({
      portKey: 'diagnostic-report-feed',
      provider: 'external-adapter',
      accessLevel: 'L1-readonly',
      readOnly: true,
      sourceLabelZh: '院内 LIS 回传',
      syncStatus: 'interrupted',
    }).syncStatus).toBe('interrupted')

    expect(capabilityMatrixItemSchema.parse({
      portKey: 'critical-alert-status',
      provider: 'external-adapter',
      accessLevel: 'L1-readonly',
      readOnly: true,
      sourceLabelZh: '医院危急值状态流',
      syncStatus: 'interrupted',
    }).syncStatus).toBe('interrupted')

    expect(capabilityMatrixItemSchema.safeParse({
      portKey: 'critical-alert-status',
      provider: 'external-adapter',
      accessLevel: 'L1-readonly',
      readOnly: true,
      sourceLabelZh: '医院危急值状态流',
      syncStatus: 'degraded',
    }).success).toBe(false)

    // Optional configuredProvider captures mismatch between configured and post-link resolved provider
    expect(capabilityMatrixItemSchema.parse({
      portKey: 'patient-channel',
      provider: 'unconnected',
      configuredProvider: 'internal',
      accessLevel: 'L0.5-upload',
      readOnly: true,
      sourceLabelZh: '未接入',
    }).configuredProvider).toBe('internal')

    expect(capabilityMatrixItemSchema.safeParse({
      portKey: 'patient-channel',
      provider: 'unconnected',
      configuredProvider: 'bogus',
      accessLevel: 'L0.5-upload',
      readOnly: true,
      sourceLabelZh: '未接入',
    }).success).toBe(false)

    // Optional degraded read-only policy metadata on plugins
    expect(capabilityMatrixResponseSchema.parse({
      items: CAPABILITY_PORT_KEYS.map(portKey => ({
        portKey,
        provider: 'unconnected' as const,
        accessLevel: 'L0.5-upload' as const,
        readOnly: true,
        sourceLabelZh: '未接入',
      })),
      plugins: [{
        moduleId: 'collaboration-canvas',
        enabled: true,
        readOnlyDegraded: true,
        writeDisabledByPolicy: 'plugin-write-business-db',
      }],
      deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: false })),
      launchSignature: 'disabled',
    }).plugins[0]).toEqual({
      moduleId: 'collaboration-canvas',
      enabled: true,
      readOnlyDegraded: true,
      writeDisabledByPolicy: 'plugin-write-business-db',
    })
  })

  it('validates partial capabilityBindings and extended capabilityMatrixResponse', () => {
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
    const plugins = [
      { moduleId: 'drg-cn' as const, enabled: true },
      { moduleId: 'voice' as const, enabled: false },
    ]
    const deploymentPolicy = DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: false,
    }))
    const parsed = capabilityMatrixResponseSchema.parse({
      items,
      plugins,
      deploymentPolicy,
      launchSignature: 'disabled',
    })
    expect(parsed.items).toHaveLength(CAPABILITY_PORT_KEYS.length)
    expect(parsed.plugins).toHaveLength(2)
    expect(parsed.deploymentPolicy).toHaveLength(DEPLOYMENT_POLICY_KEYS.length)
    expect(parsed.launchSignature).toBe('disabled')

    expect(capabilityMatrixResponseSchema.safeParse({
      items: items.slice(0, -1),
      plugins,
      deploymentPolicy,
      launchSignature: 'disabled',
    }).success).toBe(false)
    expect(capabilityMatrixResponseSchema.safeParse({
      items,
      plugins,
      deploymentPolicy,
      launchSignature: 'disabled',
      extra: true,
    }).success).toBe(false)
  })

  it('defines all 6 canonical assembly presets with aligned worldMode, capabilityScope, paymentGatePolicy, and default modules', () => {
    expect([...ASSEMBLY_PRESET_IDS]).toEqual(['full-hospital', 'specialist-lite', 'p-01', 'p-02', 'p-03', 'previsit-only'])
    expect(assemblyPresetIdSchema.options).toEqual([...ASSEMBLY_PRESET_IDS])

    const fullHospital = getAssemblyPresetDefinition('full-hospital')
    expect(fullHospital).toBe(ASSEMBLY_PRESET_DEFINITIONS['full-hospital'])
    expect(fullHospital.worldMode).toBe('sandbox')
    expect(fullHospital.capabilityScope).toBe('full-hospital')
    expect(fullHospital.defaultPaymentGatePolicy).toBe('required')
    expect(fullHospital.defaultEnabledModules).toEqual(expect.arrayContaining([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'pharmacy',
      'billing',
      'previsit',
      'outpatient',
      'inpatient',
      'clinical-proposal',
      'longitudinal-care',
      'case-simulation',
      'agent-runtime',
      'drg-cn',
      'voice',
      'fhir-interop',
      'imaging-viewer',
    ]))
    expect(fullHospital.defaultEnabledModules).not.toContain('lakehouse')
    expect(fullHospital.defaultEnabledModules).not.toContain('agent-mirage')

    const previsitOnly = getAssemblyPresetDefinition('previsit-only')
    expect(previsitOnly.worldMode).toBe('sandbox')
    expect(previsitOnly.capabilityScope).toBe('specialist-lite')
    expect(previsitOnly.defaultPaymentGatePolicy).toBe('external')
    expect(previsitOnly.defaultEnabledModules).toEqual([
      'identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'previsit', 'agent-runtime',
    ])

    const specialistLite = getAssemblyPresetDefinition('specialist-lite')
    expect(specialistLite.worldMode).toBe('sandbox')
    expect(specialistLite.capabilityScope).toBe('specialist-lite')
    expect(specialistLite.defaultPaymentGatePolicy).toBe('external')
    expect(specialistLite.defaultEnabledModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'cds',
      'outpatient',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'case-simulation',
    ])

    const p01 = getAssemblyPresetDefinition('p-01')
    expect(p01.worldMode).toBe('live')
    expect(p01.capabilityScope).toBe('specialist-lite')
    expect(p01.defaultPaymentGatePolicy).toBe('external')
    expect(p01.defaultEnabledModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'cds',
      'outpatient',
      'clinical-proposal',
      'agent-runtime',
    ])

    const p02 = getAssemblyPresetDefinition('p-02')
    expect(p02.worldMode).toBe('live')
    expect(p02.capabilityScope).toBe('specialist-lite')
    expect(p02.defaultPaymentGatePolicy).toBe('external')
    expect(p02.defaultEnabledModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'cds',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
    ])

    const p03 = getAssemblyPresetDefinition('p-03')
    expect(p03.worldMode).toBe('live')
    expect(p03.capabilityScope).toBe('specialist-lite')
    expect(p03.defaultPaymentGatePolicy).toBe('external')
    expect(p03.optionalOutpatientSupported).toBe(true)
    expect(p03.defaultEnabledModules).toEqual(p02.defaultEnabledModules)

    // Invariant across all presets: live presets strictly require specialist-lite and never include sandbox-only modules,
    // and medical-spatial stays OFF by default in all 6 presets.
    for (const presetId of ASSEMBLY_PRESET_IDS) {
      const def = getAssemblyPresetDefinition(presetId)
      expect(def.defaultEnabledModules).not.toContain('medical-spatial')
      if (def.worldMode === 'live') {
        expect(def.capabilityScope).toBe('specialist-lite')
        expect(def.defaultEnabledModules).not.toContain('case-simulation')
        expect(def.defaultEnabledModules).not.toContain('agent-mirage')
      }
    }
  })
})
