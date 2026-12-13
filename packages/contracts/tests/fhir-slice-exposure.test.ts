import { describe, expect, it } from 'vitest'
import {
  P01_FHIR_EXPOSED_RESOURCES,
  P02_FHIR_EXPOSED_RESOURCES,
  SPECIALIST_LITE_INTERNAL_ONLY_FHIR_RESOURCES,
  fhirCapabilityRegistry,
  getExposedFhirResourceCapabilities,
  isSignedFhirComposition,
  resolveExposedFhirResourceTypes,
} from '../src/fhir.ts'
import { getAssemblyPresetDefinition } from '../src/runtime-assembly.ts'

describe('FHIR slice exposure and CapabilityStatement pruning contracts', () => {
  it('keeps CarePlan read-only and owned by the longitudinal domain', () => {
    expect(fhirCapabilityRegistry.resources.find(entry => entry.type === 'CarePlan')?.ownerKind).toBe('domain-projection')
  })

  it('preserves all 28 registered resources and full searchParam targets for full-hospital', () => {
    const allTypes = fhirCapabilityRegistry.resources.map(entry => entry.type)
    expect(resolveExposedFhirResourceTypes()).toEqual(allTypes)
    expect(resolveExposedFhirResourceTypes({
      preset: 'full-hospital',
      capabilityScope: 'full-hospital',
      bootedModules: getAssemblyPresetDefinition('full-hospital').defaultEnabledModules,
    })).toEqual(allTypes)

    const capabilities = getExposedFhirResourceCapabilities({
      preset: 'full-hospital',
      capabilityScope: 'full-hospital',
      bootedModules: getAssemblyPresetDefinition('full-hospital').defaultEnabledModules,
    })
    expect(capabilities.map(entry => entry.type)).toEqual(allTypes)
    expect(capabilities.find(entry => entry.type === 'Provenance')?.searchParameters).toEqual(
      fhirCapabilityRegistry.resources.find(entry => entry.type === 'Provenance')?.searchParameters,
    )
  })

  it('strictly prunes P-01, P-02, and P-03 (without/with outpatient) resources, excludes Task & Account, and drops dangling searchParam targets', () => {
    expect([...SPECIALIST_LITE_INTERNAL_ONLY_FHIR_RESOURCES]).toEqual(['Task', 'Account'])

    const p01Types = resolveExposedFhirResourceTypes({
      preset: 'p-01',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-01').defaultEnabledModules, 'fhir-interop'],
    })
    expect([...p01Types].toSorted()).toEqual([...P01_FHIR_EXPOSED_RESOURCES].toSorted())
    expect(p01Types).not.toContain('Task')
    expect(p01Types).not.toContain('Account')
    expect(p01Types).not.toContain('ServiceRequest')
    expect(p01Types).not.toContain('DiagnosticReport')

    const p02Types = resolveExposedFhirResourceTypes({
      preset: 'p-02',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-02').defaultEnabledModules, 'fhir-interop'],
    })
    expect([...p02Types].toSorted()).toEqual([...P02_FHIR_EXPOSED_RESOURCES].toSorted())
    expect(p02Types).not.toContain('Task')
    expect(p02Types).not.toContain('Account')
    expect(p02Types).not.toContain('Encounter')
    expect(p02Types).not.toContain('Composition')

    // P-02 does not expose Encounter, so reference searchParam `encounter` must be pruned.
    const p02Capabilities = getExposedFhirResourceCapabilities({
      preset: 'p-02',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-02').defaultEnabledModules, 'fhir-interop'],
    })
    const p02AllowedSet = new Set<string>(p02Types)
    for (const capability of p02Capabilities) {
      for (const param of capability.searchParameters) {
        if (param.target !== undefined) {
          expect(param.target.length).toBeGreaterThan(0)
          for (const target of param.target) {
            expect(p02AllowedSet.has(target), `${capability.type}.${param.name} target ${target}`).toBe(true)
          }
        }
      }
    }
    expect(p02Capabilities.find(entry => entry.type === 'Observation')?.searchParameters.map(p => p.name)).toEqual(['patient'])
    expect(p02Capabilities.find(entry => entry.type === 'DiagnosticReport')?.searchParameters.map(p => p.name)).toEqual(['patient'])

    // P-03 without outpatient matches P-02 exactly
    const p03WithoutOutpatient = resolveExposedFhirResourceTypes({
      preset: 'p-03',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-03').defaultEnabledModules, 'fhir-interop'],
    })
    expect(p03WithoutOutpatient).toEqual(p02Types)

    // P-03 with outpatient merges P-02 and P-01, while keeping Task & Account excluded
    const p03WithOutpatient = resolveExposedFhirResourceTypes({
      preset: 'p-03',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-03').defaultEnabledModules, 'outpatient', 'fhir-interop'],
    })
    const expectedP03Union = [...new Set([...P02_FHIR_EXPOSED_RESOURCES, ...P01_FHIR_EXPOSED_RESOURCES])].toSorted()
    expect([...p03WithOutpatient].toSorted()).toEqual(expectedP03Union)
    expect(p03WithOutpatient).not.toContain('Task')
    expect(p03WithOutpatient).not.toContain('Account')

    // In P-03 with outpatient, Encounter IS exposed so `encounter` searchParam is retained.
    const p03WithOutpatientCaps = getExposedFhirResourceCapabilities({
      preset: 'p-03',
      capabilityScope: 'specialist-lite',
      bootedModules: [...getAssemblyPresetDefinition('p-03').defaultEnabledModules, 'outpatient', 'fhir-interop'],
    })
    expect(p03WithOutpatientCaps.find(entry => entry.type === 'Observation')?.searchParameters.map(p => p.name)).toEqual([
      'patient',
      'encounter',
    ])
  })

  it('prunes Provenance.target in partial full-hospital slices and keeps Task/Account internal even when extra modules join specialist-lite', () => {
    const partialFullCaps = getExposedFhirResourceCapabilities({
      capabilityScope: 'full-hospital',
      bootedModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'fhir-interop'],
    })
    const partialAllowed = new Set<string>(partialFullCaps.map(entry => entry.type))
    expect(partialAllowed.has('DocumentReference')).toBe(true)
    expect(partialAllowed.has('DiagnosticReport')).toBe(true)
    expect(partialAllowed.has('ChargeItem')).toBe(false)
    expect(partialAllowed.has('MedicationRequest')).toBe(false)
    expect(partialAllowed.has('Specimen')).toBe(false)
    expect(partialAllowed.has('Task')).toBe(false)

    const provenanceTargets = partialFullCaps
      .find(entry => entry.type === 'Provenance')
      ?.searchParameters.find(param => param.name === 'target')
      ?.target ?? []
    expect(provenanceTargets.length).toBeGreaterThan(0)
    for (const target of provenanceTargets) {
      expect(partialAllowed.has(target), `Provenance.target must not reference unexposed ${target}`).toBe(true)
    }
    expect(provenanceTargets).not.toContain('Specimen')
    expect(provenanceTargets).not.toContain('Task')
    expect(provenanceTargets).not.toContain('Bundle')

    // Specialist-lite with extra billing/diagnostics/pharmacy still excludes internal-only Task & Account
    const extendedLite = resolveExposedFhirResourceTypes({
      preset: 'p-02',
      capabilityScope: 'specialist-lite',
      bootedModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'billing', 'diagnostics', 'pharmacy', 'fhir-interop'],
    })
    expect(extendedLite).toContain('ChargeItem')
    expect(extendedLite).toContain('Specimen')
    expect(extendedLite).toContain('MedicationRequest')
    expect(extendedLite).not.toContain('Task')
    expect(extendedLite).not.toContain('Account')
  })

  it('distinguishes signed Composition resources from unsigned preliminary drafts', () => {
    expect(isSignedFhirComposition({ resourceType: 'Composition', id: 'comp-1', status: 'final' })).toBe(true)
    expect(isSignedFhirComposition({ resourceType: 'Composition', id: 'comp-2', status: 'amended' })).toBe(true)
    expect(isSignedFhirComposition({ resourceType: 'Composition', id: 'comp-draft', status: 'preliminary' })).toBe(false)
    expect(isSignedFhirComposition({ resourceType: 'Composition', id: 'comp-missing-status' })).toBe(false)
    expect(isSignedFhirComposition({ resourceType: 'Patient', id: 'pat-1' })).toBe(true)
  })
})
