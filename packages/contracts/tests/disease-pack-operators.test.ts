import { describe, expect, it } from 'vitest'
import {
  DISEASE_PACK_ARCHIVE_LIMITS,
  DISEASE_PACK_FORMAT_VERSION,
  diseasePackChecksumsSchema,
  diseasePackClinicalSectionSchema,
  diseasePackManifestSchema,
  diseasePackSignatureSchema,
  diseasePackSigningPayloadSchema,
  diseasePackTriggersSectionSchema,
} from '../src/disease-pack.ts'
import {
  OPERATOR_VERSION_LOCK_POLICY,
  diseasePackDegradationStateSchema,
  diseasePackOperatorDeclarationSchema,
  formatOperatorVersionKey,
  isOperatorVersionLockCompatible,
  parsePlatformOperatorResult,
  platformOperatorInputSchema,
  platformOperatorResultSchema,
  platformOperatorSubjectSchema,
  scorableFactSchema,
} from '../src/disease-pack-operators.ts'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function sampleScorableFact(overrides: Record<string, unknown> = {}) {
  return {
    category: 'laboratory',
    effectiveAt: '2026-12-01T08:00:00+08:00',
    eligibleForScoringAndRedLine: true,
    factId: 'fact-lab-1',
    ingestedAt: '2026-12-01T08:05:00+08:00',
    institutionScope: 'local',
    itemCode: {
      code: '13457-7',
      display: '低密度脂蛋白胆固醇',
      system: 'http://loinc.org',
    },
    presence: 'present',
    recordStatus: 'final',
    reportedAt: '2026-12-01T08:02:00+08:00',
    specimenOrSite: null,
    value: {
      normalizedValue: { unit: 'mmol/L', value: 3.2 },
      rawText: '3.2 mmol/L',
    },
    ...overrides,
  }
}

describe('disease-pack v2 format & platform operator contracts', () => {
  it('接收带前后事实与规范单位的比较，拒绝目标判断、非数值、缺引用和错误变化量', () => {
    const comparison = {
      kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L', delta: -2.35,
      baseline: { factId: 'baseline', measuredAt: '2026-09-01T00:00:00Z', value: 3.6 },
      latest: { factId: 'latest', measuredAt: '2026-09-24T00:00:00Z', value: 1.25 },
    }
    expect(platformOperatorResultSchema.parse(comparison)).toEqual(comparison)
    for (const invalid of [
      { ...comparison, atGoal: true },
      { ...comparison, delta: Number.NaN },
      { ...comparison, delta: 99 },
      { ...comparison, baseline: { measuredAt: comparison.baseline.measuredAt, value: 3.6 } },
      { ...comparison, latest: { ...comparison.latest, factId: 'baseline' } },
    ]) expect(platformOperatorResultSchema.safeParse(invalid).success).toBe(false)
  })
  it('validates all six PlatformOperatorResult variants including lesion-correspondence uncertain', () => {
    const validResults = [
      {
        band: 'high',
        inputsMissing: [],
        inputsUsed: ['fact-1', 'fact-2'],
        kind: 'score',
        value: 148,
      },
      {
        inputsMissing: ['age'],
        inputsUsed: [],
        kind: 'score',
        value: 0,
      },
      {
        kind: 'quantity',
        unit: 'mL/min/1.73m2',
        value: 52.4,
      },
      {
        code: 'very-high-risk',
        kind: 'classification',
      },
      {
        kind: 'trend',
        points: 3,
        slopePerYear: -4.2,
        unit: 'mL/min/1.73m2',
      },
      {
        kind: 'lesion-correspondence',
        pairs: [
          { from: 'lesion-2025-r1', relation: 'same', to: 'lesion-2026-r1' },
          { from: 'lesion-2025-l1', relation: 'different', to: 'lesion-2026-l2' },
          { from: 'lesion-2025-r2', relation: 'uncertain', to: 'lesion-2026-r2' },
        ],
      },
      {
        kind: 'unavailable',
        reason: 'insufficient-input',
      },
      {
        kind: 'unavailable',
        reason: 'operator-failed',
      },
    ]

    for (const candidate of validResults) {
      expect(platformOperatorResultSchema.parse(candidate)).toEqual(candidate)
    }

    expect(parsePlatformOperatorResult(validResults[0], 'score').kind).toBe('score')
    expect(parsePlatformOperatorResult(validResults[6], 'score').kind).toBe('unavailable')
    expect(parsePlatformOperatorResult(validResults[5], 'lesion-correspondence').kind).toBe('lesion-correspondence')
  })

  it('rejects malformed PlatformOperatorResult payloads and mismatched outputKind', () => {
    const invalidResults: unknown[] = [
      { kind: 'score', value: Number.NaN, inputsUsed: [], inputsMissing: [] },
      { kind: 'score', value: Number.POSITIVE_INFINITY, inputsUsed: [], inputsMissing: [] },
      { kind: 'score', value: 12, inputsUsed: [], inputsMissing: [], extra: true },
      { kind: 'quantity', value: 1.8 },
      { kind: 'classification', code: '' },
      { kind: 'trend', slopePerYear: -1.5, unit: 'mmol/L', points: 1 },
      {
        kind: 'lesion-correspondence',
        pairs: [{ from: 'a', to: 'b', relation: 'probable' }],
      },
      { kind: 'unavailable', reason: 'timeout' },
      { kind: 'unknown-kind', value: 1 },
    ]

    for (const candidate of invalidResults) {
      expect(platformOperatorResultSchema.safeParse(candidate).success).toBe(false)
    }

    expect(() =>
      parsePlatformOperatorResult({ kind: 'quantity', value: 1.4, unit: 'mmol/L' }, 'score'),
    ).toThrow(/does not match declared outputKind/)
  })

  it('validates PlatformOperatorInput and rejects non-scorable facts', () => {
    const validInput = {
      asOf: '2026-12-09T10:00:00+08:00',
      facts: [sampleScorableFact()],
      params: {
        highRiskThreshold: 140,
        locale: 'zh-CN',
        strictMode: true,
      },
    }
    expect(platformOperatorInputSchema.parse(validInput)).toEqual(validInput)

    expect(scorableFactSchema.safeParse(sampleScorableFact({ recordStatus: 'corrected' })).success).toBe(true)
    expect(scorableFactSchema.safeParse(sampleScorableFact({ presence: 'not-asked' })).success).toBe(false)
    expect(scorableFactSchema.safeParse(sampleScorableFact({ presence: 'unknown' })).success).toBe(false)
    expect(scorableFactSchema.safeParse(sampleScorableFact({ eligibleForScoringAndRedLine: false })).success).toBe(false)
    expect(scorableFactSchema.safeParse(sampleScorableFact({ recordStatus: 'entered-in-error' })).success).toBe(false)
  })

  it('用药暴露与手术状态可过算子边界，拒绝损坏时间、负疗程和额外患者字段', () => {
    const medicationExposure = {
      resourceType: 'MedicationRequest', reference: 'MedicationRequest/statin', requestReference: null,
      status: 'stopped', startAt: '2026-09-01T00:00:00Z', endAt: '2026-09-10T00:00:00Z', durationMs: null,
    }
    const medication = sampleScorableFact({ category: 'medication', medicationExposure })
    expect(scorableFactSchema.parse(medication)).toEqual(medication)
    for (const invalid of [{ startAt: 'yesterday' }, { durationMs: -1 }, { patientName: '合成患者' }, { requestReference: 1 }]) {
      expect(scorableFactSchema.safeParse({ ...medication, medicationExposure: { ...medicationExposure, ...invalid } }).success).toBe(false)
    }
    expect(scorableFactSchema.parse(sampleScorableFact({ category: 'procedure', sourceStatus: 'completed' }))).toMatchObject({ sourceStatus: 'completed' })
  })

  it('validates optional subject demographics on PlatformOperatorInput and rejects identity fields', () => {
    const withSubject = {
      asOf: '2026-12-09T10:00:00+08:00',
      facts: [sampleScorableFact()],
      params: {},
      subject: {
        ageYears: 62,
        sex: 'male',
      },
    }
    expect(platformOperatorInputSchema.parse(withSubject)).toEqual(withSubject)

    expect(platformOperatorSubjectSchema.parse({ ageYears: null, sex: 'unknown' })).toEqual({
      ageYears: null,
      sex: 'unknown',
    })
    expect(platformOperatorSubjectSchema.parse({ ageYears: 0, sex: 'female' })).toEqual({
      ageYears: 0,
      sex: 'female',
    })

    // Must reject non-integer or out-of-range age and any extra PII/identity fields
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: 62.5, sex: 'male' }).success).toBe(false)
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: -1, sex: 'male' }).success).toBe(false)
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: 62, sex: 'other' }).success).toBe(false)
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: 62, sex: 'male', name: '张三' }).success).toBe(false)
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: 62, sex: 'male', patientId: 'p-1' }).success).toBe(false)
    expect(platformOperatorSubjectSchema.safeParse({ ageYears: 62, sex: 'male', birthDate: '1964-01-01' }).success).toBe(false)
  })

  it('validates disease pack operator degradation metadata schema', () => {
    const valid = {
      degraded: true,
      degradedAt: '2026-12-09T10:05:00+08:00',
      operators: [
        {
          degradedAt: '2026-12-09T10:05:00+08:00',
          detail: 'instruction budget exceeded',
          operatorId: 'lipid-compare',
          operatorVersion: 1,
          reason: 'instruction-budget-exceeded',
        },
      ],
    }
    expect(diseasePackDegradationStateSchema.parse(valid)).toEqual(valid)
    for (const reason of ['cpu-budget-exceeded', 'wall-clock-timeout']) {
      const timedOut = { ...valid, operators: [{ ...valid.operators[0], reason }] }
      expect(diseasePackDegradationStateSchema.parse(timedOut)).toEqual(timedOut)
    }
    expect(diseasePackDegradationStateSchema.safeParse({ ...valid, operators: [{ ...valid.operators[0], reason: 'unknown-timeout' }] }).success).toBe(false)
    expect(diseasePackDegradationStateSchema.safeParse({ ...valid, operators: [] }).success).toBe(false)
    expect(diseasePackDegradationStateSchema.safeParse({ ...valid, degraded: false }).success).toBe(false)
  })

  it('validates operator declarations, parameter roles, entryFile path safety, and version lock contract', () => {
    const validDecl = diseasePackOperatorDeclarationSchema.parse({
      descriptionZh: '甲状腺结节跨期病灶对应算子',
      entryFile: 'operators/thyroid-lesion-correspondence.js',
      id: 'thyroid-lesion-correspondence',
      inputCategories: ['examination'],
      maxInputFacts: 128,
      outputKind: 'lesion-correspondence',
      params: [
        {
          defaultValue: 3,
          descriptionZh: '同侧位置偏差阈值（mm），越小越严格',
          key: 'maxPositionDeltaMm',
          maxValue: 10,
          minValue: 0.5,
          role: 'safety-threshold',
          tightenDirection: 'lower-is-stricter',
          unit: 'mm',
          valueType: 'number',
        },
        {
          defaultValue: 'zh-CN',
          key: 'reportLanguage',
          role: 'localization',
          valueType: 'string',
        },
      ],
      sha256: SHA_A,
      version: 1,
    })
    expect(formatOperatorVersionKey(validDecl.id, validDecl.version)).toBe('thyroid-lesion-correspondence@1')

    expect(diseasePackOperatorDeclarationSchema.safeParse({
      ...validDecl,
      entryFile: 'data/evil.js',
    }).success).toBe(false)
    expect(diseasePackOperatorDeclarationSchema.safeParse({
      ...validDecl,
      entryFile: 'operators/../escape.js',
    }).success).toBe(false)
    expect(diseasePackOperatorDeclarationSchema.safeParse({
      ...validDecl,
      params: [
        { defaultValue: 'wrong', key: 'bad-loc', role: 'localization', valueType: 'number' },
      ],
    }).success).toBe(false)
    expect(diseasePackOperatorDeclarationSchema.safeParse({
      ...validDecl,
      params: [
        { defaultValue: 1, key: 'dup', role: 'localization', valueType: 'number' },
        { defaultValue: 2, key: 'dup', role: 'localization', valueType: 'number' },
      ],
    }).success).toBe(false)

    expect(OPERATOR_VERSION_LOCK_POLICY.implementationChangeRequiresVersionBump).toBe(true)
    expect(OPERATOR_VERSION_LOCK_POLICY.historicalVersionsRetained).toBe(true)
    expect(
      isOperatorVersionLockCompatible(
        { id: 'op-a', version: 1, implementationSha256: SHA_A },
        { id: 'op-a', version: 1, implementationSha256: SHA_A },
      ),
    ).toBe(true)
    expect(
      isOperatorVersionLockCompatible(
        { id: 'op-a', version: 1, implementationSha256: SHA_A },
        { id: 'op-a', version: 1, implementationSha256: SHA_B },
      ),
    ).toBe(false)
    expect(
      isOperatorVersionLockCompatible(
        { id: 'op-a', version: 1, implementationSha256: SHA_A },
        { id: 'op-a', version: 2, implementationSha256: SHA_B },
      ),
    ).toBe(true)
  })

  it('validates manifest v2, checksums, signing payload, signature shape, and strict data section schemas', () => {
    expect(DISEASE_PACK_FORMAT_VERSION).toBe(2)
    expect(DISEASE_PACK_ARCHIVE_LIMITS).toEqual({
      maxArchiveBytes: 16 * 1024 * 1024,
      maxFileCount: 512,
      maxSingleFileBytes: 4 * 1024 * 1024,
      maxTotalUncompressedBytes: 32 * 1024 * 1024,
    })

    const manifest = diseasePackManifestSchema.parse({
      dependencies: [],
      formatVersion: 2,
      id: 'sample-pack',
      operators: [],
      packType: 'recognition',
      platformVersionRange: '>=0.1.0',
      publisher: 'clinmesh-official',
      referenceDataDependencies: [{ id: 'guideline-release', versionRange: '>=2026-01-01' }],
      signingKeyId: null,
      specialty: 'cardiology',
      status: 'active',
      supportedTasks: ['early-phenotype-recognition'],
      terminologyDependencies: [{ id: 'icd10-cn', versionRange: '>=2026' }],
      titleEn: 'Sample Pack',
      titleZh: '示例专病包',
      version: '2026-12-09.r1',
    })
    const checksums = diseasePackChecksumsSchema.parse({
      files: [
        { path: 'data/exam-suite.json', sha256: SHA_A },
        { path: 'data/triggers.json', sha256: SHA_B },
      ],
    })
    const signingPayload = diseasePackSigningPayloadSchema.parse({
      files: checksums.files,
      manifest,
    })
    expect(signingPayload.manifest.formatVersion).toBe(2)

    const signature = diseasePackSignatureSchema.parse({
      algorithm: 'Ed25519',
      keyId: 'clinmesh-key-2026-01',
      signature: 'AAAA',
    })
    expect(signature.algorithm).toBe('Ed25519')

    // Data sections reject unknown extra fields strictly
    expect(
      diseasePackTriggersSectionSchema.safeParse({
        extraField: true,
        triggers: [{
          anchors: [{ category: 'diagnosis', codePrefixes: ['I20'] }],
          condition: { category: 'diagnosis', itemCodePattern: '^I20', kind: 'fact', presence: 'present', requireEligible: true },
          id: 'cad-trigger',
        }],
      }).success,
    ).toBe(false)
    expect(
      diseasePackClinicalSectionSchema.safeParse({
        unknownSectionField: 123,
      }).success,
    ).toBe(false)
  })
})
