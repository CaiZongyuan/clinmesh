import { describe, expect, it } from 'vitest'
import type { ClinMeshAssetManifest, ClinMeshDataContract } from '@clinmesh/contracts/data-foundation'
import {
  buildDefaultDataUsagePolicy,
  egressZoneSchema,
  providerEgressZoneSchema,
} from '@clinmesh/contracts/data-policy'
import { assertRemoteVisibilityAllowed, RemoteVisibilityViolationError } from './distribution.ts'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
  inferEffectiveDataNature,
} from './policy-evaluator.ts'

function makeControlledAsset(overrides?: Partial<ClinMeshAssetManifest>): ClinMeshAssetManifest {
  return {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'dataset.controlled.deid-cardio',
    version: '1.0.0',
    category: 'research',
    packKind: 'dataset-package',
    title: 'Controlled De-identified Cardiology Fixture',
    classification: 'controlled-deidentified',
    origin: 'deidentified-real',
    nature: 'observed',
    source: {
      publisher: 'ClinMesh QA',
      sourceId: 'controlled-fixture-001',
    },
    license: {
      id: 'LicenseRef-ClinMesh-DUA-Controlled',
      redistribution: false,
    },
    deidentification: {
      attestedBy: 'ClinMesh Governance QA',
      attestedAt: '2026-12-06T00:00:00Z',
      method: 'Safe Harbor synthetic negative-test fixture (zero real PHI)',
      noDirectIdentifiers: true,
    },
    storage: {
      format: 'parquet',
      uri: 'blob://sha256/' + 'a'.repeat(64),
    },
    createdAt: '2026-12-06T00:00:00Z',
    ...overrides,
  }
}

describe('evaluateDataPolicy', () => {
  it('builds sensible default usage policies across classifications', () => {
    const controlled = buildDefaultDataUsagePolicy({
      classification: 'controlled-deidentified',
      nature: 'observed',
      redistribution: false,
    })
    expect(controlled.llmEgress).toBe('self-hosted-only')
    expect(controlled.remoteCompute).toBe('self-hosted-only')
    expect(controlled.redistribution).toBe('deny')

    const synthetic = buildDefaultDataUsagePolicy({
      classification: 'synthetic',
      nature: 'simulated',
      redistribution: true,
    })
    expect(synthetic.llmEgress).toBe('allow')
    expect(synthetic.remoteCompute).toBe('allow')
    expect(synthetic.redistribution).toBe('allow')
  })

  it('Permanent Guard 1: ALWAYS blocks Case Truth in both advisory and strict modes', () => {
    for (const enforcementMode of ['advisory', 'strict'] as const) {
      const result = evaluateDataPolicy({
        asset: {
          classification: 'synthetic',
          nature: 'simulated',
          containsCaseTruth: true,
        },
        operation: 'read',
        enforcementMode,
      })
      expect(result.allowed).toBe(false)
      expect(result.decision).toBe('deny')
      expect(result.reasonCode).toBe('POLICY_CASE_TRUTH_FORBIDDEN')
      expect(result.permanentGuardTriggered).toBe(true)
    }

    const requestFlagResult = evaluateDataPolicy({
      asset: {
        classification: 'synthetic',
        nature: 'simulated',
      },
      operation: 'analysis',
      enforcementMode: 'advisory',
      containsCaseTruth: true,
    })
    expect(requestFlagResult.allowed).toBe(false)
    expect(requestFlagResult.reasonCode).toBe('POLICY_CASE_TRUTH_FORBIDDEN')
    expect(requestFlagResult.permanentGuardTriggered).toBe(true)
  })

  it('Permanent Guard 2: ALWAYS blocks raw PHI or unattested deidentified assets in both modes', () => {
    for (const enforcementMode of ['advisory', 'strict'] as const) {
      const rawPhi = evaluateDataPolicy({
        asset: {
          classification: 'public-deidentified',
          nature: 'observed',
          deidentificationNoDirectIdentifiers: true,
          containsRawPhi: true,
        },
        operation: 'analysis',
        enforcementMode,
      })
      expect(rawPhi.allowed).toBe(false)
      expect(rawPhi.reasonCode).toBe('POLICY_RAW_PHI_FORBIDDEN')
      expect(rawPhi.permanentGuardTriggered).toBe(true)

      const unattested = evaluateDataPolicy({
        asset: {
          classification: 'controlled-deidentified',
          origin: 'deidentified-real',
          nature: 'observed',
        },
        operation: 'read',
        enforcementMode,
      })
      expect(unattested.allowed).toBe(false)
      expect(unattested.reasonCode).toBe('POLICY_RAW_PHI_FORBIDDEN')
      expect(unattested.permanentGuardTriggered).toBe(true)
    }
  })

  it('Permanent Guard 3: ALWAYS blocks pushing restricted or non-redistributable assets to public remotes', () => {
    const controlled = assetManifestToPolicyDescriptor(makeControlledAsset())
    for (const enforcementMode of ['advisory', 'strict'] as const) {
      const res = evaluateDataPolicy({
        asset: controlled,
        operation: 'push-public-remote',
        enforcementMode,
      })
      expect(res.allowed).toBe(false)
      expect(res.decision).toBe('deny')
      expect(res.reasonCode).toBe('POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED')
      expect(res.permanentGuardTriggered).toBe(true)
    }

    const usagePolicyDeny = evaluateDataPolicy({
      asset: {
        classification: 'synthetic',
        nature: 'simulated',
        licenseRedistribution: true,
        usagePolicy: {
          read: 'allow',
          analysis: 'allow',
          llmEgress: 'allow',
          remoteCompute: 'allow',
          modelTraining: 'allow',
          export: 'allow',
          redistribution: 'deny',
        },
      },
      operation: 'push-public-remote',
      enforcementMode: 'advisory',
    })
    expect(usagePolicyDeny.allowed).toBe(false)
    expect(usagePolicyDeny.reasonCode).toBe('POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED')
    expect(usagePolicyDeny.permanentGuardTriggered).toBe(true)

    const publicRedistributable = evaluateDataPolicy({
      asset: {
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        licenseRedistribution: true,
        deidentificationNoDirectIdentifiers: true,
      },
      operation: 'push-public-remote',
      enforcementMode: 'strict',
    })
    expect(publicRedistributable.allowed).toBe(true)
    expect(publicRedistributable.decision).toBe('allow')
  })

  it('Permanent Guard 4: ALWAYS blocks simulated/mixed nature or synthetic fieldDerivations in observed research/training', () => {
    for (const operation of ['observed-research', 'observed-model-training'] as const) {
      for (const nature of ['simulated', 'mixed'] as const) {
        const res = evaluateDataPolicy({
          asset: {
            classification: 'public-deidentified',
            nature,
            deidentificationNoDirectIdentifiers: true,
          },
          operation,
          enforcementMode: 'advisory',
        })
        expect(res.allowed).toBe(false)
        expect(res.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
        expect(res.permanentGuardTriggered).toBe(true)
      }

      const syntheticFieldRes = evaluateDataPolicy({
        asset: {
          classification: 'public-deidentified',
          nature: 'observed',
          deidentificationNoDirectIdentifiers: true,
          fieldDerivations: ['observed', 'normalized', 'synthetic'],
        },
        operation,
        enforcementMode: 'advisory',
      })
      expect(syntheticFieldRes.allowed).toBe(false)
      expect(syntheticFieldRes.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
      expect(syntheticFieldRes.permanentGuardTriggered).toBe(true)
    }

    const pureObserved = evaluateDataPolicy({
      asset: {
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        deidentificationNoDirectIdentifiers: true,
        fieldDerivations: ['observed', 'normalized', 'derived'],
      },
      operation: 'observed-research',
      enforcementMode: 'strict',
    })
    expect(pureObserved.allowed).toBe(true)
    expect(pureObserved.decision).toBe('allow')
  })

  it('enforces configurable llm-egress policy: advisory warns & allows, strict blocks cloud, self-hosted allowed in both', () => {
    const controlled = assetManifestToPolicyDescriptor(makeControlledAsset())

    // Default advisory mode on cloud -> allowed with advisory warning
    const cloudAdvisory = evaluateDataPolicy({
      asset: controlled,
      operation: 'llm-egress',
      targetEgressZone: 'cloud',
    })
    expect(cloudAdvisory.enforcementMode).toBe('advisory')
    expect(cloudAdvisory.allowed).toBe(true)
    expect(cloudAdvisory.decision).toBe('advisory')
    expect(cloudAdvisory.reasonCode).toBe('POLICY_LLM_EGRESS_ADVISORY')
    expect(cloudAdvisory.permanentGuardTriggered).toBe(false)
    expect(cloudAdvisory.advisoryWarnings.length).toBeGreaterThan(0)

    // Strict mode on cloud -> blocked
    const cloudStrict = evaluateDataPolicy({
      asset: controlled,
      operation: 'llm-egress',
      enforcementMode: 'strict',
      targetEgressZone: 'cloud',
    })
    expect(cloudStrict.allowed).toBe(false)
    expect(cloudStrict.decision).toBe('deny')
    expect(cloudStrict.reasonCode).toBe('POLICY_LLM_EGRESS_BLOCKED')
    expect(cloudStrict.permanentGuardTriggered).toBe(false)

    // Self-hosted allowed in both modes
    for (const enforcementMode of ['advisory', 'strict'] as const) {
      const selfHosted = evaluateDataPolicy({
        asset: controlled,
        operation: 'llm-egress',
        enforcementMode,
        targetEgressZone: 'self-hosted',
      })
      expect(selfHosted.allowed).toBe(true)
      expect(selfHosted.decision).toBe('allow')
      expect(selfHosted.reasonCode).toBe('POLICY_ALLOWED')
    }

    // schema-only rule: allows metadata-only (includesRowData: false), restricts row data on cloud
    const schemaOnlyAsset = {
      ...controlled,
      usagePolicy: {
        ...buildDefaultDataUsagePolicy({ classification: 'controlled-deidentified' }),
        llmEgress: 'schema-only' as const,
      },
    }
    expect(
      evaluateDataPolicy({
        asset: schemaOnlyAsset,
        operation: 'llm-egress',
        enforcementMode: 'strict',
        targetEgressZone: 'cloud',
        includesRowData: false,
      }).allowed,
    ).toBe(true)
    expect(
      evaluateDataPolicy({
        asset: schemaOnlyAsset,
        operation: 'llm-egress',
        enforcementMode: 'strict',
        targetEgressZone: 'cloud',
        includesRowData: true,
      }),
    ).toMatchObject({
      allowed: false,
      decision: 'deny',
      reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
    })

    // deny rule blocks even self-hosted in strict mode and warns in advisory mode
    const denyAsset = {
      ...controlled,
      usagePolicy: {
        ...buildDefaultDataUsagePolicy({ classification: 'controlled-deidentified' }),
        llmEgress: 'deny' as const,
      },
    }
    expect(
      evaluateDataPolicy({
        asset: denyAsset,
        operation: 'llm-egress',
        enforcementMode: 'strict',
        targetEgressZone: 'self-hosted',
      }),
    ).toMatchObject({
      allowed: false,
      decision: 'deny',
      reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
    })
  })

  it('enforces configurable remote-compute policy across advisory and strict modes', () => {
    const controlled = assetManifestToPolicyDescriptor(makeControlledAsset())

    const advisory = evaluateDataPolicy({
      asset: controlled,
      operation: 'remote-compute',
      enforcementMode: 'advisory',
      targetEgressZone: 'cloud',
    })
    expect(advisory.allowed).toBe(true)
    expect(advisory.decision).toBe('advisory')
    expect(advisory.reasonCode).toBe('POLICY_REMOTE_COMPUTE_ADVISORY')
    expect(advisory.advisoryWarnings.length).toBeGreaterThan(0)

    const strict = evaluateDataPolicy({
      asset: controlled,
      operation: 'remote-compute',
      enforcementMode: 'strict',
      targetEgressZone: 'cloud',
    })
    expect(strict.allowed).toBe(false)
    expect(strict.decision).toBe('deny')
    expect(strict.reasonCode).toBe('POLICY_REMOTE_COMPUTE_BLOCKED')

    const selfHosted = evaluateDataPolicy({
      asset: controlled,
      operation: 'remote-compute',
      enforcementMode: 'strict',
      targetEgressZone: 'self-hosted',
    })
    expect(selfHosted.allowed).toBe(true)
    expect(selfHosted.decision).toBe('allow')
  })

  it('extracts contract fieldDerivations via assetManifestToPolicyDescriptor', () => {
    const manifest = makeControlledAsset({
      classification: 'public-deidentified',
      origin: 'open-dataset',
      license: { id: 'CC-BY-4.0', redistribution: true },
    })
    const contract: ClinMeshDataContract = {
      schemaVersion: 'clinmesh.contract.v1',
      id: 'contract.mixed-demo',
      version: '1.0.0',
      assetId: manifest.id,
      title: 'Mixed Demo Contract',
      fields: [
        { name: 'age', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        { name: 'hba1c_pct', type: 'number', required: false, nullable: true, derivation: 'synthetic' },
      ],
      qualityRules: [],
    }
    const descriptor = assetManifestToPolicyDescriptor(manifest, [contract])
    const res = evaluateDataPolicy({
      asset: descriptor,
      operation: 'observed-research',
      enforcementMode: 'advisory',
    })
    expect(res.allowed).toBe(false)
    expect(res.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
    expect(res.permanentGuardTriggered).toBe(true)
  })

  it('exports egressZoneSchema alias and fails closed when targetEgressZone is omitted on self-hosted-only operations', () => {
    expect(egressZoneSchema).toBe(providerEgressZoneSchema)
    expect(egressZoneSchema.parse('cloud')).toBe('cloud')
    expect(egressZoneSchema.parse('self-hosted')).toBe('self-hosted')

    const selfHostedOnlyPolicy = {
      read: 'allow' as const,
      analysis: 'self-hosted-only' as const,
      llmEgress: 'self-hosted-only' as const,
      remoteCompute: 'self-hosted-only' as const,
      modelTraining: 'self-hosted-only' as const,
      export: 'allow' as const,
      redistribution: 'deny' as const,
    }
    const baseAsset = {
      classification: 'controlled-deidentified' as const,
      origin: 'deidentified-real' as const,
      nature: 'observed' as const,
      deidentificationNoDirectIdentifiers: true,
      usagePolicy: selfHostedOnlyPolicy,
    }

    const cases = [
      { operation: 'analysis' as const, strictCode: 'POLICY_USAGE_RULE_BLOCKED', advisoryCode: 'POLICY_USAGE_RULE_ADVISORY' },
      { operation: 'observed-model-training' as const, strictCode: 'POLICY_USAGE_RULE_BLOCKED', advisoryCode: 'POLICY_USAGE_RULE_ADVISORY' },
      { operation: 'llm-egress' as const, strictCode: 'POLICY_LLM_EGRESS_BLOCKED', advisoryCode: 'POLICY_LLM_EGRESS_ADVISORY' },
      { operation: 'remote-compute' as const, strictCode: 'POLICY_REMOTE_COMPUTE_BLOCKED', advisoryCode: 'POLICY_REMOTE_COMPUTE_ADVISORY' },
    ] as const

    for (const entry of cases) {
      // Omitting targetEgressZone MUST default conservatively to 'cloud' (fail-closed)
      const strictRes = evaluateDataPolicy({
        asset: baseAsset,
        operation: entry.operation,
        enforcementMode: 'strict',
      })
      expect(strictRes.allowed).toBe(false)
      expect(strictRes.decision).toBe('deny')
      expect(strictRes.reasonCode).toBe(entry.strictCode)

      const advRes = evaluateDataPolicy({
        asset: baseAsset,
        operation: entry.operation,
        enforcementMode: 'advisory',
      })
      expect(advRes.allowed).toBe(true)
      expect(advRes.decision).toBe('advisory')
      expect(advRes.reasonCode).toBe(entry.advisoryCode)
      expect(advRes.advisoryWarnings.length).toBeGreaterThan(0)

      // Explicit self-hosted passes in strict mode
      const selfHostedRes = evaluateDataPolicy({
        asset: baseAsset,
        operation: entry.operation,
        enforcementMode: 'strict',
        targetEgressZone: 'self-hosted',
      })
      expect(selfHostedRes.allowed).toBe(true)
      expect(selfHostedRes.decision).toBe('allow')
    }
  })

  it('defaults reference-licensed redistribution to false (fail-closed) across Policy Evaluator and Remote Distribution', () => {
    const defaultRefPolicy = buildDefaultDataUsagePolicy({
      classification: 'reference-licensed',
      nature: 'reference',
    })
    expect(defaultRefPolicy.redistribution).toBe('deny')
    expect(defaultRefPolicy.export).toBe('deny')
    expect(defaultRefPolicy.remoteCompute).toBe('self-hosted-only')
    expect(defaultRefPolicy.modelTraining).toBe('self-hosted-only')

    const refEval = evaluateDataPolicy({
      asset: {
        classification: 'reference-licensed',
        origin: 'reference-standard',
        nature: 'reference',
      },
      operation: 'push-public-remote',
      enforcementMode: 'advisory',
    })
    expect(refEval.allowed).toBe(false)
    expect(refEval.reasonCode).toBe('POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED')
    expect(refEval.permanentGuardTriggered).toBe(true)

    const refManifest = makeControlledAsset({
      classification: 'reference-licensed',
      origin: 'reference-standard',
      nature: 'reference',
      deidentification: undefined,
      license: { id: 'SNOMED-CT-Licensed', redistribution: false },
    })
    expect(() =>
      assertRemoteVisibilityAllowed(refManifest, {
        id: 'pub-remote',
        label: 'Public',
        kind: 'local',
        visibility: 'public',
        rootDir: '/tmp/pub',
      }),
    ).toThrow(RemoteVisibilityViolationError)
  })

  it('prevents synthetic or authored-synthetic assets from masquerading as observed to bypass Guard 4', () => {
    expect(
      inferEffectiveDataNature({ classification: 'synthetic', nature: 'observed' }),
    ).toBe('simulated')
    expect(
      inferEffectiveDataNature({
        classification: 'public-deidentified',
        origin: 'authored-synthetic',
        nature: 'observed',
      }),
    ).toBe('simulated')

    for (const operation of ['observed-research', 'observed-model-training'] as const) {
      const syntheticMasquerade = evaluateDataPolicy({
        asset: {
          classification: 'synthetic',
          nature: 'observed',
        },
        operation,
        enforcementMode: 'advisory',
      })
      expect(syntheticMasquerade.allowed).toBe(false)
      expect(syntheticMasquerade.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
      expect(syntheticMasquerade.permanentGuardTriggered).toBe(true)

      const authoredSyntheticMasquerade = evaluateDataPolicy({
        asset: {
          classification: 'public-deidentified',
          origin: 'authored-synthetic',
          nature: 'observed',
          deidentificationNoDirectIdentifiers: true,
        },
        operation,
        enforcementMode: 'advisory',
      })
      expect(authoredSyntheticMasquerade.allowed).toBe(false)
      expect(authoredSyntheticMasquerade.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
      expect(authoredSyntheticMasquerade.permanentGuardTriggered).toBe(true)
    }
  })
})
