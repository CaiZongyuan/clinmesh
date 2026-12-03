import { describe, expect, it } from 'vitest'
import {
  artifactRemoteConfigSchema,
  casePackSchema,
  clinMeshAssetManifestSchema,
  clinMeshDataContractSchema,
  clinMeshPackManifestSchema,
  datasetPackageSchema,
  environmentBundleSchema,
  hospitalConfigurationPackSchema,
  knowledgePackageSchema,
  parseCasePackYamlOrJson,
  parseDataContractYamlOrJson,
  parseDatasetPackageYamlOrJson,
  parseKnowledgePackageYamlOrJson,
  parseManifestYamlOrJson,
  parseReferenceDataPackageYamlOrJson,
  referenceDataPackageSchema,
  toFrictionlessDataPackage,
  toOdcs32Contract,
  validateRecordsAgainstContract,
  type ClinMeshAssetManifest,
  type ClinMeshDataContract,
} from '../src/schemas.ts'

const VALID_SHA256 = 'a'.repeat(64)

function makeSyntheticManifest(overrides?: Partial<ClinMeshAssetManifest>): ClinMeshAssetManifest {
  return {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'clinmesh.synthetic.outpatient-cohort',
    version: '1.0.0',
    category: 'simulation',
    packKind: 'dataset-package',
    title: 'Synthetic Outpatient Cohort',
    description: 'Pure synthetic cohort for testing governance pipelines.',
    classification: 'synthetic',
    origin: 'authored-synthetic',
    source: {
      publisher: 'ClinMesh QA',
      sourceId: 'qa-synth-001',
      url: 'https://example.org/datasets/qa-synth-001',
      retrievedAt: '2026-12-01T00:00:00Z',
    },
    license: {
      id: 'CC0-1.0',
      redistribution: true,
      attribution: 'ClinMesh Synthetic Fixtures',
      termsUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    },
    storage: {
      format: 'parquet',
      uri: 'datasets/outpatient-cohort.parquet',
      sha256: VALID_SHA256,
      byteLength: 4096,
    },
    clinicalMetadata: {
      codeSystems: ['http://hl7.org/fhir/sid/icd-10', 'http://loinc.org'],
      country: 'CN',
      locale: 'zh-CN',
      population: 'adult-outpatient',
    },
    contractRef: 'clinmesh.contract.outpatient-cohort@1.0.0',
    lineage: {
      recipeId: 'recipe.fhir-to-silver',
      recipeVersion: '1.2.0',
      parentAssetIds: ['clinmesh.bronze.fhir-raw'],
      snapshotId: 'snap-001',
    },
    createdAt: '2026-12-01T08:00:00Z',
    ...overrides,
  }
}

function makeSampleContract(): ClinMeshDataContract {
  return {
    schemaVersion: 'clinmesh.contract.v1',
    id: 'clinmesh.contract.outpatient-cohort',
    version: '1.0.0',
    assetId: 'clinmesh.synthetic.outpatient-cohort',
    title: 'Outpatient Cohort Table Contract',
    description: 'Validates normalized outpatient encounter summary records.',
    fields: [
      {
        name: 'encounterId',
        type: 'string',
        required: true,
        nullable: false,
        description: 'Unique encounter identifier',
      },
      {
        name: 'ageYears',
        type: 'integer',
        required: true,
        nullable: false,
        min: 0,
        max: 130,
      },
      {
        name: 'sex',
        type: 'string',
        required: true,
        nullable: false,
        allowedValues: ['male', 'female', 'other', 'unknown'],
      },
      {
        name: 'diagnosisCode',
        type: 'string',
        required: true,
        nullable: false,
        codeSystem: 'http://hl7.org/fhir/sid/icd-10',
      },
      {
        name: 'visitDate',
        type: 'date',
        required: true,
        nullable: false,
      },
      {
        name: 'recordedAt',
        type: 'datetime',
        required: false,
        nullable: true,
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        nullable: true,
      },
    ],
    qualityRules: [
      {
        id: 'qr-min-rows',
        kind: 'row-count-min',
        params: { min: 2 },
        severity: 'error',
      },
      {
        id: 'qr-unique-encounter',
        kind: 'unique',
        field: 'encounterId',
        severity: 'error',
      },
      {
        id: 'qr-not-null-diagnosis',
        kind: 'not-null',
        field: 'diagnosisCode',
        params: { rejectEmptyString: true },
        severity: 'error',
      },
      {
        id: 'qr-adult-age-warn',
        kind: 'range',
        field: 'ageYears',
        params: { min: 18, max: 95 },
        severity: 'warning',
      },
      {
        id: 'qr-encounter-regex',
        kind: 'regex',
        field: 'encounterId',
        params: { pattern: '^ENC-[0-9]{4}$' },
        severity: 'error',
      },
      {
        id: 'qr-icd10-code',
        kind: 'code-system',
        field: 'diagnosisCode',
        params: { pattern: '^[A-Z][0-9]{2}(\\.[0-9A-Z]{1,4})?$' },
        severity: 'error',
      },
    ],
    aiContext: {
      synonyms: ['outpatient_visits', 'ambulatory_encounters'],
      semanticRole: 'clinical-encounter-fact',
      usageNotes: 'Safe for SQL on FHIR cohort filtering; excludes hidden simulation truth.',
    },
  }
}

describe('Asset Manifest & De-identification Attestation schemas', () => {
  it('accepts valid synthetic and reference-licensed manifests without deidentification attestation', () => {
    const synthetic = clinMeshAssetManifestSchema.parse(makeSyntheticManifest())
    expect(synthetic.classification).toBe('synthetic')

    const licensed = clinMeshAssetManifestSchema.parse(
      makeSyntheticManifest({
        id: 'cn-health.icd10',
        category: 'reference',
        packKind: 'reference-package',
        classification: 'reference-licensed',
        origin: 'reference-standard',
        license: { id: 'NHC-Standard', redistribution: false },
      }),
    )
    expect(licensed.classification).toBe('reference-licensed')
  })

  it('requires deidentification attestation with noDirectIdentifiers: true for public-deidentified and controlled-deidentified', () => {
    for (const classification of ['public-deidentified', 'controlled-deidentified'] as const) {
      const missingAttestation = clinMeshAssetManifestSchema.safeParse(
        makeSyntheticManifest({ classification, origin: 'open-dataset' }),
      )
      expect(missingAttestation.success).toBe(false)

      const falseNoDirectId = clinMeshAssetManifestSchema.safeParse(
        makeSyntheticManifest({
          classification,
          origin: 'open-dataset',
          deidentification: {
            attestedBy: 'data-steward@hospital.test',
            attestedAt: '2026-12-01T08:00:00Z',
            method: 'HIPAA Safe Harbor + date shift',
            noDirectIdentifiers: false as unknown as true,
          },
        }),
      )
      expect(falseNoDirectId.success).toBe(false)

      const validAttested = clinMeshAssetManifestSchema.parse(
        makeSyntheticManifest({
          classification,
          origin: classification === 'controlled-deidentified' ? 'deidentified-real' : 'open-dataset',
          deidentification: {
            attestedBy: 'data-steward@hospital.test',
            attestedAt: '2026-12-01T08:00:00Z',
            method: 'Safe Harbor removal of 18 direct identifiers',
            noDirectIdentifiers: true,
            notes: 'Verified by automated scanner and steward sign-off.',
          },
        }),
      )
      expect(validAttested.deidentification?.noDirectIdentifiers).toBe(true)
    }
  })

  it('rejects deidentified-real origin paired with non-deidentified classifications or missing attestation', () => {
    for (const invalidClassification of ['synthetic', 'reference-licensed'] as const) {
      const result = clinMeshAssetManifestSchema.safeParse(
        makeSyntheticManifest({
          classification: invalidClassification,
          origin: 'deidentified-real',
          deidentification: {
            attestedBy: 'steward',
            attestedAt: '2026-12-01T08:00:00Z',
            method: 'Safe Harbor',
            noDirectIdentifiers: true,
          },
        }),
      )
      expect(result.success).toBe(false)
    }

    const withoutAttestation = clinMeshAssetManifestSchema.safeParse(
      makeSyntheticManifest({
        classification: 'public-deidentified',
        origin: 'deidentified-real',
      }),
    )
    expect(withoutAttestation.success).toBe(false)
  })

  it('enforces single-segment safe IDs/versions and packKind consistency on pack manifests', () => {
    for (const badSegment of ['a/b', 'a\\b', '.', '..', 'x..y', '.staging', '.backup', 'bad\0id']) {
      expect(clinMeshAssetManifestSchema.safeParse(makeSyntheticManifest({ id: badSegment })).success).toBe(false)
      expect(clinMeshAssetManifestSchema.safeParse(makeSyntheticManifest({ version: badSegment })).success).toBe(false)
      expect(
        clinMeshPackManifestSchema.safeParse({
          schemaVersion: 'clinmesh.pack.v1',
          packId: badSegment,
          version: '1.0.0',
          packKind: 'dataset-package',
          assetManifest: makeSyntheticManifest(),
          payloadFiles: [],
          mediaRefs: [],
          createdAt: '2026-12-01T08:00:00Z',
        }).success,
      ).toBe(false)
    }

    // Mismatched packKind, packId, or version between pack manifest and assetManifest is rejected
    const mismatchedKind = clinMeshPackManifestSchema.safeParse({
      schemaVersion: 'clinmesh.pack.v1',
      packId: 'clinmesh.synthetic.outpatient-cohort',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: makeSyntheticManifest({ packKind: 'dataset-package' }),
      payloadFiles: [],
      mediaRefs: [],
      createdAt: '2026-12-01T08:00:00Z',
    })
    expect(mismatchedKind.success).toBe(false)

    const mismatchedId = clinMeshPackManifestSchema.safeParse({
      schemaVersion: 'clinmesh.pack.v1',
      packId: 'other-pack-id',
      version: '1.0.0',
      packKind: 'dataset-package',
      assetManifest: makeSyntheticManifest({ id: 'clinmesh.synthetic.outpatient-cohort', version: '1.0.0' }),
      payloadFiles: [],
      mediaRefs: [],
      createdAt: '2026-12-01T08:00:00Z',
    })
    expect(mismatchedId.success).toBe(false)

    const mismatchedVersion = clinMeshPackManifestSchema.safeParse({
      schemaVersion: 'clinmesh.pack.v1',
      packId: 'clinmesh.synthetic.outpatient-cohort',
      version: '2.0.0',
      packKind: 'dataset-package',
      assetManifest: makeSyntheticManifest({ id: 'clinmesh.synthetic.outpatient-cohort', version: '1.0.0' }),
      payloadFiles: [],
      mediaRefs: [],
      createdAt: '2026-12-01T08:00:00Z',
    })
    expect(mismatchedVersion.success).toBe(false)
  })

  it('parses YAML, JSON, and flow-style YAML manifests identically via parseManifestYamlOrJson', () => {
    const manifest = makeSyntheticManifest()
    const fromJson = parseManifestYamlOrJson(JSON.stringify(manifest))
    const flowYaml = `{ schemaVersion: clinmesh.asset.v1, id: clinmesh.synthetic.outpatient-cohort, version: 1.0.0, category: simulation, packKind: dataset-package, title: Synthetic Outpatient Cohort, classification: synthetic, origin: authored-synthetic, source: { publisher: ClinMesh QA, sourceId: qa-synth-001 }, license: { id: CC0-1.0, redistribution: true }, storage: { format: parquet, uri: datasets/outpatient-cohort.parquet }, createdAt: "2026-12-01T08:00:00Z" }`
    const fromFlowYaml = parseManifestYamlOrJson(flowYaml)
    expect(fromFlowYaml.id).toBe('clinmesh.synthetic.outpatient-cohort')
    expect(fromFlowYaml.classification).toBe('synthetic')
    const yamlDoc = [
      'schemaVersion: clinmesh.asset.v1',
      'id: clinmesh.synthetic.outpatient-cohort',
      'version: 1.0.0',
      'category: simulation',
      'packKind: dataset-package',
      'title: Synthetic Outpatient Cohort',
      'description: Pure synthetic cohort for testing governance pipelines.',
      'classification: synthetic',
      'origin: authored-synthetic',
      'source:',
      '  publisher: ClinMesh QA',
      '  sourceId: qa-synth-001',
      '  url: https://example.org/datasets/qa-synth-001',
      '  retrievedAt: "2026-12-01T00:00:00Z"',
      'license:',
      '  id: CC0-1.0',
      '  redistribution: true',
      '  attribution: ClinMesh Synthetic Fixtures',
      '  termsUrl: https://creativecommons.org/publicdomain/zero/1.0/',
      'storage:',
      '  format: parquet',
      '  uri: datasets/outpatient-cohort.parquet',
      `  sha256: ${VALID_SHA256}`,
      '  byteLength: 4096',
      'clinicalMetadata:',
      '  codeSystems:',
      '    - http://hl7.org/fhir/sid/icd-10',
      '    - http://loinc.org',
      '  country: CN',
      '  locale: zh-CN',
      '  population: adult-outpatient',
      'contractRef: clinmesh.contract.outpatient-cohort@1.0.0',
      'lineage:',
      '  recipeId: recipe.fhir-to-silver',
      '  recipeVersion: 1.2.0',
      '  parentAssetIds:',
      '    - clinmesh.bronze.fhir-raw',
      '  snapshotId: snap-001',
      'createdAt: "2026-12-01T08:00:00Z"',
    ].join('\n')
    const fromYaml = parseManifestYamlOrJson(yamlDoc)
    expect(fromYaml).toEqual(fromJson)
    expect(() => parseManifestYamlOrJson('   ')).toThrow(/empty/i)
  })
})

describe('Data Contract validation engine & Frictionless / ODCS 3.2 exporters', () => {
  it('validates records against field types, bounds, allowedValues, and all 6 quality rules', () => {
    const contract = parseDataContractYamlOrJson(JSON.stringify(makeSampleContract()))

    const validRecords = [
      {
        encounterId: 'ENC-0001',
        ageYears: 54,
        sex: 'male',
        diagnosisCode: 'I21.0',
        visitDate: '2026-11-15',
        recordedAt: '2026-11-15T09:30:00Z',
        notes: null,
      },
      {
        encounterId: 'ENC-0002',
        ageYears: 12, // triggers warning-level adult age range rule, NOT an error!
        sex: 'female',
        diagnosisCode: 'J06.9',
        visitDate: '2026-11-16',
      },
    ]

    const cleanResult = validateRecordsAgainstContract(validRecords, contract)
    expect(cleanResult.passed).toBe(true)
    expect(cleanResult.errorCount).toBe(0)
    expect(cleanResult.warningCount).toBe(1)
    expect(cleanResult.issues[0]?.ruleId).toBe('qr-adult-age-warn')

    const brokenRecords = [
      {
        encounterId: 'BAD-ID',
        ageYears: 150, // exceeds field max 130 + warning range
        sex: 'invalid-sex',
        diagnosisCode: '999-INVALID',
        visitDate: '2026-02-30', // invalid calendar date
      },
      {
        encounterId: 'BAD-ID', // duplicate!
        ageYears: 45,
        sex: 'male',
        diagnosisCode: '',
        visitDate: '2026-11-17',
      },
    ]

    const failedResult = validateRecordsAgainstContract(brokenRecords, contract)
    expect(failedResult.passed).toBe(false)
    expect(failedResult.errorCount).toBeGreaterThanOrEqual(6)
    const ruleIds = new Set(failedResult.issues.map(issue => issue.ruleId))
    expect(ruleIds.has('field:ageYears:max')).toBe(true)
    expect(ruleIds.has('field:sex:allowedValues')).toBe(true)
    expect(ruleIds.has('field:visitDate:type')).toBe(true)
    expect(ruleIds.has('qr-unique-encounter')).toBe(true)
    expect(ruleIds.has('qr-encounter-regex')).toBe(true)
    expect(ruleIds.has('qr-icd10-code')).toBe(true)
    expect(ruleIds.has('qr-not-null-diagnosis')).toBe(true)

    const emptyResult = validateRecordsAgainstContract([], contract)
    expect(emptyResult.passed).toBe(false)
    expect(emptyResult.issues.some(issue => issue.ruleId === 'qr-min-rows')).toBe(true)

    // Calendar date rollover inside datetime (e.g. Feb 30) is strictly rejected
    const rolloverResult = validateRecordsAgainstContract(
      [
        {
          encounterId: 'ENC-0001',
          ageYears: 54,
          sex: 'male',
          diagnosisCode: 'I21.0',
          visitDate: '2026-11-15',
          recordedAt: '2026-02-30T09:30:00Z',
        },
        {
          encounterId: 'ENC-0002',
          ageYears: 55,
          sex: 'female',
          diagnosisCode: 'J06.9',
          visitDate: '2026-11-16',
          recordedAt: '2026-11-16T09:30:00Z',
        },
      ],
      contract,
    )
    expect(rolloverResult.passed).toBe(false)
    expect(rolloverResult.issues.some(issue => issue.ruleId === 'field:recordedAt:type')).toBe(true)

    // Invalid regex patterns in quality rules produce structured errors instead of uncaught SyntaxError
    const badRegexContract: ClinMeshDataContract = {
      ...contract,
      qualityRules: [
        {
          id: 'qr-bad-regex',
          kind: 'regex',
          field: 'encounterId',
          params: { pattern: '[unclosed(' },
          severity: 'warning',
        },
        {
          id: 'qr-bad-code-regex',
          kind: 'code-system',
          field: 'diagnosisCode',
          params: { pattern: '*invalid' },
          severity: 'warning',
        },
      ],
    }
    const badRegexResult = validateRecordsAgainstContract(validRecords, badRegexContract)
    expect(badRegexResult.passed).toBe(false)
    expect(badRegexResult.errorCount).toBe(2)
    expect(badRegexResult.issues.map(issue => issue.ruleId)).toEqual(['qr-bad-regex', 'qr-bad-code-regex'])

    // Stateful global/sticky regex flags ('g'/'y') reset lastIndex cleanly across every row
    const globalRegexContract: ClinMeshDataContract = {
      ...contract,
      qualityRules: [
        {
          id: 'qr-global-regex',
          kind: 'regex',
          field: 'encounterId',
          params: { pattern: '^ENC-[0-9]{4}$', flags: 'g' },
          severity: 'error',
        },
      ],
    }
    const globalRegexResult = validateRecordsAgainstContract(validRecords, globalRegexContract)
    expect(globalRegexResult.passed).toBe(true)
    expect(globalRegexResult.errorCount).toBe(0)
  })

  it('rejects malformed data contracts (duplicate fields, invalid bounds, missing rule field)', () => {
    const base = makeSampleContract()
    expect(
      clinMeshDataContractSchema.safeParse({
        ...base,
        fields: [...base.fields, { name: 'encounterId', type: 'string', required: true, nullable: false }],
      }).success,
    ).toBe(false)

    expect(
      clinMeshDataContractSchema.safeParse({
        ...base,
        fields: [{ name: 'age', type: 'integer', required: true, nullable: false, min: 100, max: 10 }],
      }).success,
    ).toBe(false)

    expect(
      clinMeshDataContractSchema.safeParse({
        ...base,
        qualityRules: [{ id: 'missing-field', kind: 'unique', severity: 'error' }],
      }).success,
    ).toBe(false)
  })

  it('exports deterministic Frictionless Data Package and ODCS 3.2 contract preserving dependencies, lineage, nullable, and qualityRules', () => {
    const manifest = makeSyntheticManifest({
      dependencies: [{ id: 'cn-health', version: '0.5.2' }],
    })
    const contract = makeSampleContract()

    const pkg1 = toFrictionlessDataPackage(manifest, contract)
    const pkg2 = toFrictionlessDataPackage(manifest, contract)
    expect(JSON.stringify(pkg1)).toBe(JSON.stringify(pkg2))
    expect(pkg1.profile).toBe('tabular-data-package')
    expect(pkg1.resources[0]?.hash).toBe(`sha256:${VALID_SHA256}`)
    expect(pkg1.resources[0]?.schema?.fields.find(f => f.name === 'diagnosisCode')?.['x-codeSystem']).toBe(
      'http://hl7.org/fhir/sid/icd-10',
    )
    expect(pkg1.resources[0]?.schema?.fields.find(f => f.name === 'encounterId')?.nullable).toBe(false)
    expect(pkg1.resources[0]?.schema?.fields.find(f => f.name === 'notes')?.nullable).toBe(true)
    expect(pkg1['x-clinmesh'].classification).toBe('synthetic')
    expect(pkg1['x-clinmesh'].dependencies).toEqual([{ id: 'cn-health', version: '0.5.2' }])
    expect(pkg1['x-clinmesh'].lineage).toEqual(manifest.lineage)
    expect(pkg1['x-clinmesh'].qualityRules).toHaveLength(contract.qualityRules.length)

    const pkgWithoutContract = toFrictionlessDataPackage(manifest)
    expect(pkgWithoutContract.profile).toBe('data-package')
    expect(pkgWithoutContract.resources[0]?.schema).toBeUndefined()

    const odcs1 = toOdcs32Contract(manifest, contract)
    const odcs2 = toOdcs32Contract(manifest, contract)
    expect(JSON.stringify(odcs1)).toBe(JSON.stringify(odcs2))
    expect(odcs1.apiVersion).toBe('v3.2.0')
    expect(odcs1.kind).toBe('DataContract')
    expect(odcs1.schema[0]?.properties.find(p => p.name === 'recordedAt')?.logicalType).toBe('timestamp')
    expect(odcs1.schema[0]?.properties.find(p => p.name === 'notes')?.nullable).toBe(true)
    expect(odcs1.quality).toHaveLength(contract.qualityRules.length)
    expect(odcs1.customProperties.some(prop => prop.property === 'clinmesh.aiContext')).toBe(true)
    expect(odcs1.customProperties.find(prop => prop.property === 'clinmesh.dependencies')?.value).toEqual([
      { id: 'cn-health', version: '0.5.2' },
    ])
    expect(odcs1.customProperties.find(prop => prop.property === 'clinmesh.lineage')?.value).toEqual(manifest.lineage)
  })
})

describe('Remote config, Hospital Configuration Pack, and Environment Bundle schemas', () => {
  it('validates all 4 remote kinds and strictly rejects embedded secrets', () => {
    expect(
      artifactRemoteConfigSchema.parse({
        id: 'local-nas',
        label: 'Local NAS',
        kind: 'local',
        visibility: 'private',
        rootDir: '/mnt/clinmesh-packs',
      }).kind,
    ).toBe('local')

    expect(
      artifactRemoteConfigSchema.parse({
        id: 'team-r2',
        label: 'Cloudflare R2 Private',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        bucket: 'clinmesh-private',
        region: 'auto',
        prefix: 'packs-v1',
      }).kind,
    ).toBe('s3')

    const hf = artifactRemoteConfigSchema.parse({
      id: 'org-hf',
      label: 'HF Private Datasets',
      kind: 'huggingface',
      visibility: 'private',
      repoId: 'clinmesh-org/golden-cases',
    })
    expect(hf.kind).toBe('huggingface')
    if (hf.kind === 'huggingface') {
      expect(hf.repoType).toBe('dataset')
      expect(hf.branch).toBe('main')
    }

    expect(
      artifactRemoteConfigSchema.parse({
        id: 'gh-releases',
        label: 'GitHub Releases',
        kind: 'https-release',
        visibility: 'public',
        baseUrl: 'https://github.com/CaiZongyuan/clinmesh/releases/download/v1.0.0',
      }).kind,
    ).toBe('https-release')

    // Secret keys MUST NEVER be accepted inside remote config!
    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'bad-s3',
        label: 'Leaky S3',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        region: 'us-east-1',
        secretAccessKey: 'super-secret',
      }).success,
    ).toBe(false)

    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'bad-hf',
        label: 'Leaky HF',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'org/repo',
        token: 'hf_leak_token',
      }).success,
    ).toBe(false)

    // Path-traversal repoId segments are rejected
    for (const badRepoId of ['../..', 'owner/..', './.', '../repo', 'owner/.', 'a..b/repo']) {
      expect(
        artifactRemoteConfigSchema.safeParse({
          id: 'bad-hf-repo',
          label: 'Bad HF Repo',
          kind: 'huggingface',
          visibility: 'private',
          repoId: badRepoId,
        }).success,
      ).toBe(false)
    }

    // URLs with embedded user:pass@ credentials or disallowed protocols are strictly rejected
    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'cred-s3',
        label: 'Cred URL S3',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://user:pass@r2.example.com',
        bucket: 'packs',
        region: 'auto',
      }).success,
    ).toBe(false)

    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'cred-hf',
        label: 'Cred URL HF',
        kind: 'huggingface',
        visibility: 'private',
        repoId: 'org/repo',
        hubBaseUrl: 'https://tok:secret@huggingface.co',
      }).success,
    ).toBe(false)

    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'http-release',
        label: 'Plain HTTP Release',
        kind: 'https-release',
        visibility: 'public',
        baseUrl: 'http://releases.example.com/v1',
      }).success,
    ).toBe(false)

    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'ftp-s3',
        label: 'FTP S3',
        kind: 's3',
        visibility: 'private',
        endpoint: 'ftp://s3.example.com',
        bucket: 'packs',
        region: 'auto',
      }).success,
    ).toBe(false)

    // Unsafe S3 prefix, unsafe HF pathPrefix, and non-DNS bucket when forcePathStyle is false are rejected
    for (const badPrefix of ['../escape', '/leading', 'a\\b', 'a\0b']) {
      expect(
        artifactRemoteConfigSchema.safeParse({
          id: 'bad-s3-prefix',
          label: 'Bad Prefix',
          kind: 's3',
          visibility: 'private',
          endpoint: 'https://r2.example.com',
          bucket: 'packs',
          region: 'auto',
          prefix: badPrefix,
        }).success,
      ).toBe(false)
      expect(
        artifactRemoteConfigSchema.safeParse({
          id: 'bad-hf-prefix',
          label: 'Bad HF Prefix',
          kind: 'huggingface',
          visibility: 'private',
          repoId: 'org/repo',
          pathPrefix: badPrefix,
        }).success,
      ).toBe(false)
    }

    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'vhost-bad-bucket',
        label: 'Bad Vhost Bucket',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://s3.amazonaws.com',
        bucket: 'Bad_Bucket_Name',
        region: 'us-east-1',
        forcePathStyle: false,
      }).success,
    ).toBe(false)
    expect(
      artifactRemoteConfigSchema.safeParse({
        id: 'vhost-good-bucket',
        label: 'Good Vhost Bucket',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://s3.amazonaws.com',
        bucket: 'clinmesh-packs.v1',
        region: 'us-east-1',
        forcePathStyle: false,
      }).success,
    ).toBe(true)
  })

  it('validates all 6 pack schemas (reference, hospital, knowledge, case, dataset, environment-bundle)', () => {
    const refPkg = parseReferenceDataPackageYamlOrJson(
      JSON.stringify({
        schemaVersion: 'clinmesh.reference-package.v1',
        packId: 'cn-health-core',
        version: '0.5.2',
        providerId: 'cn-health',
        releaseId: 'cn-health-2026-01',
        title: 'China National Clinical Reference Package',
        country: 'CN',
        locale: 'zh-CN',
        codeSystems: ['http://hl7.org/fhir/sid/icd-10', 'http://loinc.org'],
        domains: ['diagnosis', 'laboratory', 'medication'],
        license: { id: 'NHC-Standard', redistribution: false },
        artifacts: [{ path: 'sqlite/reference.sqlite', format: 'sqlite', domain: 'diagnosis' }],
      }),
    )
    expect(referenceDataPackageSchema.parse(refPkg).providerId).toBe('cn-health')

    const knowledgePkg = parseKnowledgePackageYamlOrJson(
      JSON.stringify({
        schemaVersion: 'clinmesh.knowledge-package.v1',
        packId: 'cn-cardio-guidelines',
        version: '2026.1',
        title: 'Cardiology Clinical Guidelines',
        language: 'zh-CN',
        specialty: 'cardiology',
        sources: [{ publisher: 'CSC', sourceId: 'csc-acs-2025' }],
        license: { id: 'CC-BY-4.0', redistribution: true },
        topics: [{ topicId: 'stemi-2025', title: 'STEMI Management', documentPath: 'topics/stemi.md' }],
      }),
    )
    expect(knowledgePackageSchema.parse(knowledgePkg).topics).toHaveLength(1)

    const casePkg = parseCasePackYamlOrJson(
      JSON.stringify({
        schemaVersion: 'clinmesh.case-pack.v1',
        packId: 'pci-golden-01',
        version: '1.0.0',
        title: 'Acute STEMI PCI Case',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        deidentification: {
          attestedBy: 'irb-steward',
          attestedAt: '2026-12-01T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        caseSource: {
          sourcePath: 'source/external-history.json',
          format: 'fhir-r5-bundle',
          readonlyExternalHistory: true,
        },
        caseTruthPath: 'truth/case-truth.json',
      }),
    )
    expect(casePackSchema.parse(casePkg).caseSource.readonlyExternalHistory).toBe(true)

    // CasePack with deidentified-real missing attestation is rejected
    expect(
      casePackSchema.safeParse({
        ...casePkg,
        deidentification: undefined,
      }).success,
    ).toBe(false)

    const datasetPkg = parseDatasetPackageYamlOrJson(
      JSON.stringify({
        schemaVersion: 'clinmesh.dataset-package.v1',
        packId: 'mimic-iv-demo-silver',
        version: '2.1.0',
        title: 'MIMIC-IV FHIR Demo Silver Tables',
        medallionLayer: 'silver',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        deidentification: {
          attestedBy: 'physionet',
          attestedAt: '2026-12-01T00:00:00Z',
          method: 'MIMIC-IV deidentification',
          noDirectIdentifiers: true,
        },
        tables: [{ name: 'encounters', path: 'tables/encounters.parquet', format: 'parquet', rowCount: 100 }],
      }),
    )
    expect(datasetPackageSchema.parse(datasetPkg).medallionLayer).toBe('silver')

    const hospitalPack = hospitalConfigurationPackSchema.parse({
      schemaVersion: 'clinmesh.hospital-pack.v1',
      packId: 'cn-renhe-general',
      version: '1.0.0',
      hospital: {
        id: 'renhe-general',
        name: 'ClinMesh 临床仿真医院',
        country: 'CN',
        locale: 'zh-CN',
        timezone: 'Asia/Shanghai',
        currency: { code: 'CNY', symbol: '¥', minorUnitExponent: 2 },
      },
      enabledModules: ['identity', 'hospital-catalog', 'outpatient', 'inpatient', 'drg-cn'],
      referencePackages: [{ id: 'cn-health', version: '0.5.2' }],
      policies: { drgGroupingMode: 'chs-drg-2.0', registrationFeeFen: 1500 },
      organization: { departments: [{ id: 'dept-cardio', name: '心血管内科' }] },
      catalog: { medications: [{ code: 'MED-001', enabled: true }] },
      clinicalRecordTemplate: {
        templateId: 'cn-outpatient-12-field-v1',
        locale: 'zh-CN',
        sections: [{ key: 'chiefComplaint', label: '主诉', required: true }],
      },
    })
    expect(hospitalPack.hospital.currency.code).toBe('CNY')

    const bundle = environmentBundleSchema.parse({
      schemaVersion: 'clinmesh.bundle.v1',
      bundleId: 'clinmesh-pci-demo-env',
      version: '1.0.0',
      title: 'Renhe PCI Demo Environment',
      hospitalConfig: { id: 'cn-renhe-general', version: '1.0.0' },
      referencePackages: [{ id: 'cn-health', version: '0.5.2' }],
      knowledgePackages: [{ id: 'cn-cardiology-guidelines', version: '2026.1' }],
      casePacks: [{ id: 'pci-golden-case-01', version: '1.0.0' }],
      datasetPackages: [{ id: 'mimic-iv-demo-silver', version: '2.1.0' }],
    })
    expect(bundle.casePacks).toHaveLength(1)

    // Strict schema prevents embedding raw records inside an Environment Bundle.
    expect(
      environmentBundleSchema.safeParse({
        ...bundle,
        embeddedPatients: [{ id: 'p1' }],
      }).success,
    ).toBe(false)
  })
})
