import { describe, expect, it } from 'vitest'
import {
  runtimeAssemblyProfileV2Schema,
  type AssemblyModuleStatus,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
} from './schemas.ts'
import {
  evaluateModuleToggleOff,
  evaluateModuleToggleOn,
  evaluateRemotePushGuard,
  isModuleToggleLocked,
  validateAssemblySelection,
} from './topology.ts'

const MODULES: readonly AssemblyModuleStatus[] = [
  { id: 'identity', layer: 1, tier: 'core', dependsOn: [], requiredBy: ['hospital-catalog', 'billing', 'outpatient'], implementedInModuleHost: true, summary: '', booted: true, enabled: true, pendingRestart: false },
  { id: 'hospital-catalog', layer: 1, tier: 'core', dependsOn: ['identity'], requiredBy: ['billing', 'outpatient'], implementedInModuleHost: true, summary: '', booted: true, enabled: true, pendingRestart: false },
  { id: 'billing', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog'], requiredBy: ['outpatient', 'inpatient'], implementedInModuleHost: true, summary: '', booted: true, enabled: true, pendingRestart: false },
  { id: 'outpatient', layer: 2, tier: 'domain', dependsOn: ['identity', 'hospital-catalog', 'billing'], requiredBy: ['inpatient'], implementedInModuleHost: true, summary: '', booted: true, enabled: true, pendingRestart: false },
  { id: 'inpatient', layer: 2, tier: 'domain', dependsOn: ['billing', 'outpatient'], requiredBy: [], implementedInModuleHost: true, summary: '', booted: true, enabled: true, pendingRestart: false },
  { id: 'lakehouse', layer: 4, tier: 'optional', dependsOn: ['identity'], requiredBy: [], implementedInModuleHost: true, summary: '', booted: false, enabled: false, pendingRestart: false },
  { id: 'agent-mirage', layer: 4, tier: 'optional', dependsOn: ['identity'], requiredBy: [], implementedInModuleHost: false, summary: '', booted: false, enabled: false, pendingRestart: false },
]

describe('data-governance client topology & Two-Zone visibility helpers', () => {
  it('blocks disabling core modules and modules with transitive active dependents', () => {
    const coreCheck = evaluateModuleToggleOff(MODULES, ['identity', 'hospital-catalog', 'billing'], 'identity')
    expect(coreCheck.canDisable).toBe(false)
    expect(coreCheck.reason).toBe('core-module')

    const depCheck = evaluateModuleToggleOff(
      MODULES,
      ['identity', 'hospital-catalog', 'billing', 'outpatient', 'inpatient'],
      'billing',
    )
    expect(depCheck.canDisable).toBe(false)
    expect(depCheck.reason).toBe('depended-upon')
    expect(depCheck.dependentModules).toEqual(['inpatient', 'outpatient'])
    expect(depCheck.dependentChains).toContainEqual(['billing', 'outpatient', 'inpatient'])
    expect(depCheck.dependentChains).toContainEqual(['billing', 'inpatient'])

    const leafCheck = evaluateModuleToggleOff(
      MODULES,
      ['identity', 'hospital-catalog', 'billing', 'outpatient', 'inpatient'],
      'inpatient',
    )
    expect(leafCheck.canDisable).toBe(true)
  })

  it('computes transitive prerequisites on enable and detects selection violations', () => {
    const onCheck = evaluateModuleToggleOn(MODULES, ['identity', 'hospital-catalog'], 'inpatient')
    expect(onCheck.missingDependencies).toEqual(['billing', 'outpatient'])
    expect(onCheck.transitiveDependencies).toEqual(['billing', 'outpatient'])

    const violations = validateAssemblySelection(MODULES, ['identity', 'inpatient', 'agent-mirage'])
    expect(violations).toEqual(expect.arrayContaining([
      { moduleId: 'hospital-catalog', kind: 'core-disabled' },
      { moduleId: 'billing', kind: 'required-domain-disabled' },
      { moduleId: 'outpatient', kind: 'required-domain-disabled' },
      { moduleId: 'inpatient', kind: 'missing-dependency', missingDependencies: ['billing', 'outpatient'] },
      { moduleId: 'agent-mirage', kind: 'unimplemented-module-enabled' },
    ]))

    expect(isModuleToggleLocked(MODULES[0]!)).toBe(true) // core
    expect(isModuleToggleLocked(MODULES[2]!)).toBe(true) // domain
    expect(isModuleToggleLocked(MODULES[5]!)).toBe(false) // implemented optional
    expect(isModuleToggleLocked(MODULES[6]!)).toBe(true) // unimplemented optional preview
  })

  it('enforces Two-Zone visibility guard against public remotes and read-only https-release remotes', () => {
    const restrictedManifest: ClinMeshAssetManifest = {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'case-1',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Restricted Case Pack',
      classification: 'controlled-deidentified',
      origin: 'deidentified-real',
      source: { publisher: 'IRB', sourceId: 'irb-1' },
      license: { id: 'LicenseRef-Internal', redistribution: false },
      deidentification: {
        attestedBy: 'Privacy Officer',
        attestedAt: '2026-12-01T00:00:00.000Z',
        method: 'Safe Harbor',
        noDirectIdentifiers: true,
      },
      storage: { format: 'clinmesh.case-pack.v1', uri: 'pack://case-1@1.0.0' },
      createdAt: '2026-12-01T00:00:00.000Z',
    }
    const publicRemote: ArtifactRemoteConfig = {
      id: 'hf-pub',
      label: 'Public HF',
      kind: 'huggingface',
      visibility: 'public',
      repoId: 'org/pub',
      repoType: 'dataset',
      branch: 'main',
    }
    const privateRemote: ArtifactRemoteConfig = {
      ...publicRemote,
      id: 'hf-priv',
      visibility: 'private',
    }
    const httpsRemote: ArtifactRemoteConfig = {
      id: 'https-mirror',
      label: 'HTTPS',
      kind: 'https-release',
      visibility: 'public',
      baseUrl: 'https://releases.example.org',
    }

    const blocked = evaluateRemotePushGuard(restrictedManifest, publicRemote)
    expect(blocked.allowed).toBe(false)
    expect(blocked.visibilityViolation).toBe(true)
    expect(blocked.reasons.length).toBe(3)

    const allowed = evaluateRemotePushGuard(restrictedManifest, privateRemote)
    expect(allowed.allowed).toBe(true)
    expect(allowed.visibilityViolation).toBe(false)

    const readOnly = evaluateRemotePushGuard(restrictedManifest, httpsRemote)
    expect(readOnly.allowed).toBe(false)
    expect(readOnly.readOnlyRemote).toBe(true)
  })

  it('accepts optional canonical preset IDs in Web runtimeAssemblyProfileV2Schema and rejects unknown presets', () => {
    const base = {
      schemaVersion: 2 as const,
      worldMode: 'live' as const,
      capabilityScope: 'specialist-lite' as const,
      enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      paymentGatePolicy: 'external' as const,
      capabilityBindings: {},
      activatedPacks: {},
      updatedAt: '2026-12-09T02:00:00.000Z',
    }
    expect(runtimeAssemblyProfileV2Schema.parse({ ...base, preset: 'p-01' }).preset).toBe('p-01')
    expect(runtimeAssemblyProfileV2Schema.parse(base).preset).toBeUndefined()
    expect(runtimeAssemblyProfileV2Schema.safeParse({ ...base, preset: 'p-99' }).success).toBe(false)
  })
})
