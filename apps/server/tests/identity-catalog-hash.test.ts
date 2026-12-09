import { describe, expect, it } from 'vitest'
import { listHisOperations, type HisOperationDefinition } from '@clinmesh/contracts/his-operations'
import { computeOperationCatalogHash } from '../src/modules/identity/index.ts'

function withModifiedOperation(
  operationId: string,
  patch: Partial<Pick<HisOperationDefinition, 'identities' | 'previewable' | 'worlds'>>,
): HisOperationDefinition[] {
  let matched = false
  const next = listHisOperations().map((operation) => {
    if (operation.id !== operationId) return operation
    matched = true
    return {
      ...operation,
      ...patch,
    }
  })
  if (!matched) {
    throw new Error(`Expected operation in catalog: ${operationId}`)
  }
  return next
}

describe('computeOperationCatalogHash', () => {
  it('returns a deterministic SHA-256 hash matching the current catalog', () => {
    const defaultHash = computeOperationCatalogHash()
    expect(defaultHash).toMatch(/^[a-f0-9]{64}$/)
    expect(computeOperationCatalogHash(listHisOperations())).toBe(defaultHash)
  })

  it('changes when any operation worlds metadata changes without polluting the default cache', () => {
    const baseline = computeOperationCatalogHash()

    const narrowedLiveOp = computeOperationCatalogHash(
      withModifiedOperation('patient.search', { worlds: ['sandbox'] }),
    )
    expect(narrowedLiveOp).not.toBe(baseline)

    const widenedSandboxOp = computeOperationCatalogHash(
      withModifiedOperation('admin.pci-case.prepare', { worlds: ['sandbox', 'live'] }),
    )
    expect(widenedSandboxOp).not.toBe(baseline)
    expect(widenedSandboxOp).not.toBe(narrowedLiveOp)

    expect(computeOperationCatalogHash()).toBe(baseline)
  })

  it('changes when any operation identities metadata changes without polluting the default cache', () => {
    const baseline = computeOperationCatalogHash()

    const widenedCommand = computeOperationCatalogHash(
      withModifiedOperation('patient.create', { identities: ['agent', 'human'] }),
    )
    expect(widenedCommand).not.toBe(baseline)

    const withSystem = computeOperationCatalogHash(
      withModifiedOperation('patient.search', { identities: ['agent', 'human', 'system'] }),
    )
    expect(withSystem).not.toBe(baseline)
    expect(withSystem).not.toBe(widenedCommand)

    expect(computeOperationCatalogHash()).toBe(baseline)
  })

  it('changes when any operation previewable metadata changes without polluting the default cache', () => {
    const baseline = computeOperationCatalogHash()

    const flippedOff = computeOperationCatalogHash(
      withModifiedOperation('encounter.diagnosis.confirm', { previewable: false }),
    )
    expect(flippedOff).not.toBe(baseline)

    const flippedOn = computeOperationCatalogHash(
      withModifiedOperation('patient.create', { previewable: true }),
    )
    expect(flippedOn).not.toBe(baseline)
    expect(flippedOn).not.toBe(flippedOff)

    expect(computeOperationCatalogHash()).toBe(baseline)
  })
})
