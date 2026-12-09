import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { afterEach, describe, expect, it } from 'vitest'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  diseasePackCatalogListSchema,
  diseasePackRuntimeBundleSchema,
  type DiseasePackOperatorDeclaration,
} from '@clinmesh/contracts/disease-pack'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import type { ActorContext } from '../src/kernel/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  DiseasePackRegistry,
  DiseasePackRuntimeError,
  QuickJsOperatorSandbox,
  deriveOperatorSubject,
  resolveOperatorParams,
  selectScorableFactsForOperator,
} from '../src/modules/clinical-evidence/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const tempDirs: string[] = []
const closeCallbacks: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    await closeCallbacks.pop()!()
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { force: true, recursive: true })
  }
})

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

interface FixtureOperatorSpec {
  readonly entryFile?: string | undefined
  readonly id: string
  readonly inputCategories: DiseasePackOperatorDeclaration['inputCategories']
  readonly maxInputFacts: number
  readonly outputKind: DiseasePackOperatorDeclaration['outputKind']
  readonly params?: DiseasePackOperatorDeclaration['params'] | undefined
  readonly source: string
  readonly version: number
}

async function createFixtureV2PackDir(options: {
  readonly id: string
  readonly operators: readonly FixtureOperatorSpec[]
  readonly version: string
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `clinmesh-w5-2a1-pack-${options.id}-`))
  tempDirs.push(dir)
  await mkdir(join(dir, 'data'), { recursive: true })
  if (options.operators.length > 0) {
    await mkdir(join(dir, 'operators'), { recursive: true })
  }

  const dataFiles: Record<string, string> = {
    'data/clinical.json': `${JSON.stringify({
      toolPolicy: {
        allowedTools: ['outpatient.disease-packs.read'],
        forbiddenActions: [],
      },
    }, null, 2)}\n`,
    'data/exam-suite.json': `${JSON.stringify({
      examSuite: {
        cases: [
          {
            caseId: `${options.id}-pos-1`,
            expectedActive: true,
            facts: [{ category: 'diagnosis', code: 'I25.1', display: '冠心病' }],
            titleZh: '正例',
          },
        ],
        passThreshold: 1,
      },
    }, null, 2)}\n`,
    'data/recognition-card.json': `${JSON.stringify({
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '用于算子运行时集成测试',
        id: `${options.id}-card`,
        summaryZh: '算子测试夹具包',
        titleZh: '算子测试包',
      },
    }, null, 2)}\n`,
    'data/triggers.json': `${JSON.stringify({
      inapplicablePopulations: [],
      triggers: [
        {
          anchors: [{ category: 'diagnosis', conceptCodes: ['I25.1'] }],
          condition: {
            category: 'diagnosis',
            itemCodes: ['I25.1'],
            kind: 'fact',
            presence: 'present',
            requireEligible: true,
          },
          descriptionZh: '诊断触发',
          id: 'dx-trigger',
        },
      ],
    }, null, 2)}\n`,
  }

  const operatorDeclarations: DiseasePackOperatorDeclaration[] = []
  const checksumFiles: Array<{ path: string; sha256: string }> = []

  for (const [relPath, content] of Object.entries(dataFiles)) {
    await writeFile(join(dir, relPath), content, 'utf8')
    checksumFiles.push({ path: relPath, sha256: sha256Utf8(content) })
  }

  for (const op of options.operators) {
    const entryFile = op.entryFile ?? `operators/${op.id}-v${op.version}.js`
    await writeFile(join(dir, entryFile), op.source, 'utf8')
    const digest = sha256Utf8(op.source)
    checksumFiles.push({ path: entryFile, sha256: digest })
    operatorDeclarations.push({
      entryFile,
      id: op.id,
      inputCategories: op.inputCategories,
      maxInputFacts: op.maxInputFacts,
      outputKind: op.outputKind,
      params: op.params ?? [],
      sha256: digest,
      version: op.version,
    })
  }

  checksumFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const manifest = {
    dependencies: [],
    formatVersion: 2,
    id: options.id,
    operators: operatorDeclarations,
    packType: 'recognition',
    platformVersionRange: '>=0.1.0 <2.0.0',
    publisher: 'clinmesh-test',
    referenceDataDependencies: [],
    signingKeyId: null,
    specialty: 'cardiology',
    status: 'active',
    supportedTasks: ['early-triage-recognition'],
    terminologyDependencies: [],
    titleEn: `Fixture Pack ${options.id}`,
    titleZh: `夹具包 ${options.id}`,
    version: options.version,
  }

  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await writeFile(join(dir, 'checksums.json'), `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`, 'utf8')
  return dir
}

async function bootTestRuntime(options?: {
  readonly diseasePackDirs?: readonly string[] | undefined
  readonly databasePath?: string | undefined
  readonly demoPassword?: string | undefined
}) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w5-2a1-rt-'))
  tempDirs.push(dir)
  const origin = 'http://localhost'
  const demoPassword = options?.demoPassword ?? randomUUID()
  const databasePath = options?.databasePath ?? join(dir, 'clinmesh.sqlite')
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: randomUUID() + randomUUID(),
    chatCompletionsProvider: {
      completeJson: async () => { throw new Error('unexpected model call') },
    },
    cursorSecret: randomUUID() + randomUUID(),
    databasePath,
    demoPassword,
    ...(options?.diseasePackDirs === undefined ? {} : { diseasePackDirs: options.diseasePackDirs }),
    includeBuiltinDraftDiseasePacks: false,
    migrationMode: 'apply',
    skipStartupExamVerification: true,
    trustedOrigins: [origin],
  })
  closeCallbacks.push(() => runtime.close())

  const signIn = await runtime.app.request('/api/auth/sign-in/email', {
    body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: demoPassword }),
    headers: { 'content-type': 'application/json', origin },
    method: 'POST',
  })
  expect(signIn.status).toBe(200)
  const doctorCookie = signIn.headers.get('set-cookie')!.split(';', 1)[0]!
  const actor: ActorContext = await runtime.identity.resolveRequestActor(
    new Headers({ cookie: doctorCookie }),
    'GET',
    '/api/his/v1/catalogs/disease-packs',
  )
  const scenario = {
    epoch: actor.epoch,
    scenarioRunId: actor.scenarioRunId,
    workspaceId: actor.workspaceId,
  }
  return { actor, databasePath, demoPassword, doctorCookie, origin, runtime, scenario }
}

function makeSyntheticClinicalFact(overrides: Partial<ClinicalFact> = {}): ClinicalFact {
  return {
    category: 'laboratory',
    clinicianVerification: {
      note: null,
      verified: false,
      verifiedAt: null,
      verifiedByActorId: null,
      verifiedByPractitionerId: null,
    },
    conflictingFactIds: [],
    effectiveAt: '2026-12-01T08:00:00+08:00',
    eligibleForScoringAndRedLine: true,
    factId: 'fact-1',
    ineligibleReasons: [],
    ingestedAt: '2026-12-01T08:05:00+08:00',
    institutionScope: 'local',
    isExpiredAtAsOf: false,
    itemCode: {
      code: '13457-7',
      display: 'LDL-C',
      system: 'http://loinc.org',
    },
    mappingVersion: 'clinmesh-fact-map-v1',
    method: null,
    orderedAt: null,
    presence: 'present',
    provenance: {
      recordId: 'obs-1',
      recordType: 'Observation',
      recordVersion: '1',
      sourceSystemId: 'clinmesh-his-fhir',
    },
    qualityFlags: [],
    recordStatus: 'final',
    relation: {
      supersededByFactId: null,
      supersedesFactId: null,
    },
    reportedAt: '2026-12-01T08:02:00+08:00',
    requiresRecheckPrompt: false,
    specimenOrSite: null,
    suspiciousReasons: [],
    validityDays: null,
    value: {
      normalizedValue: { unit: 'mmol/L', value: 2.8 },
      rawText: '2.8 mmol/L',
    },
    verificationStatus: 'not-applicable',
    ...overrides,
  }
}

describe('operator runtime pure domain rules (W5-2a1)', () => {
  it('filters scorable facts with presence whitelist, excludes entered-in-error & ineligible, keeps future corrected, and truncates deterministically', () => {
    const facts: ClinicalFact[] = [
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-01T08:00:00+08:00', factId: 'f-old' }),
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-05T08:00:00+08:00', factId: 'f-tie-b' }),
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-05T08:00:00+08:00', factId: 'f-tie-a' }),
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-06T08:00:00+08:00', factId: 'f-absent', presence: 'absent' }),
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-07T08:00:00+08:00', factId: 'f-not-asked', presence: 'not-asked' }),
      // Simulate future W4-2 'unknown' presence and 'corrected' recordStatus at runtime boundary
      makeSyntheticClinicalFact({
        effectiveAt: '2026-12-07T09:00:00+08:00',
        factId: 'f-unknown-future',
        presence: 'unknown' as ClinicalFact['presence'],
      }),
      makeSyntheticClinicalFact({
        effectiveAt: '2026-12-08T08:00:00+08:00',
        factId: 'f-corrected-future',
        recordStatus: 'corrected' as ClinicalFact['recordStatus'],
      }),
      makeSyntheticClinicalFact({ effectiveAt: '2026-12-09T08:00:00+08:00', factId: 'f-eie', recordStatus: 'entered-in-error' }),
      makeSyntheticClinicalFact({
        effectiveAt: '2026-12-09T09:00:00+08:00',
        eligibleForScoringAndRedLine: false,
        factId: 'f-unverified-ext',
        institutionScope: 'external',
      }),
      makeSyntheticClinicalFact({ category: 'diagnosis', effectiveAt: '2026-12-09T10:00:00+08:00', factId: 'f-wrong-cat' }),
    ]

    const selected = selectScorableFactsForOperator(facts, {
      inputCategories: ['laboratory'],
      maxInputFacts: 3,
    })

    // Expected order (newest effectiveAt first, then factId ascending):
    // 1. f-corrected-future (Dec 8)
    // 2. f-absent (Dec 6)
    // 3. f-tie-a (Dec 5, 'f-tie-a' < 'f-tie-b')
    // (f-tie-b and f-old truncated by maxInputFacts=3)
    expect(selected.map(f => f.factId)).toEqual(['f-corrected-future', 'f-absent', 'f-tie-a'])
  })

  it('validates defaults, safety-threshold bounds, localization types, and rejects undeclared keys', () => {
    const decl: Pick<DiseasePackOperatorDeclaration, 'id' | 'params' | 'version'> = {
      id: 'lipid-check',
      params: [
        {
          defaultValue: 1.8,
          key: 'targetMmolL',
          maxValue: 3.4,
          minValue: 1.0,
          role: 'safety-threshold',
          tightenDirection: 'lower-is-stricter',
          unit: 'mmol/L',
          valueType: 'number',
        },
        {
          defaultValue: 'zh-CN',
          key: 'locale',
          role: 'localization',
          valueType: 'string',
        },
      ],
      version: 1,
    }

    expect(resolveOperatorParams(decl)).toEqual({ locale: 'zh-CN', targetMmolL: 1.8 })
    expect(resolveOperatorParams(decl, { targetMmolL: 1.4 })).toEqual({ locale: 'zh-CN', targetMmolL: 1.4 })

    expect(() => resolveOperatorParams(decl, { undeclaredKey: 1 })).toThrow(DiseasePackRuntimeError)
    expect(() => resolveOperatorParams(decl, { targetMmolL: 0.5 })).toThrow(DiseasePackRuntimeError)
    expect(() => resolveOperatorParams(decl, { targetMmolL: 4.0 })).toThrow(DiseasePackRuntimeError)
    expect(() => resolveOperatorParams(decl, { targetMmolL: '1.8' })).toThrow(DiseasePackRuntimeError)
    expect(() => resolveOperatorParams(decl, { locale: 123 })).toThrow(DiseasePackRuntimeError)
  })

  it('derives subject demographics strictly as ageYears + sex without leaking PII', () => {
    const subject = deriveOperatorSubject(
      {
        birthDate: '1964-06-15',
        gender: 'female',
        id: 'patient-secret-1',
        identifier: [{ value: 'ID-123456' }],
        name: [{ text: '王某某' }],
      },
      '2026-12-09T10:00:00+08:00',
    )
    expect(subject).toEqual({ ageYears: 62, sex: 'female' })
    expect(Object.keys(subject!).sort()).toEqual(['ageYears', 'sex'])
    expect(deriveOperatorSubject({ gender: 'other' }, '2026-12-09T10:00:00+08:00')).toEqual({
      ageYears: null,
      sex: 'unknown',
    })
    expect(deriveOperatorSubject(null, '2026-12-09T10:00:00+08:00')).toBeUndefined()
  })
})

describe('disease-pack operator host runtime integration (W5-2a1)', () => {
  it('filters real ledger facts (excluding not-asked, entered-in-error, unverified external, and undeclared categories), passes subject & validated params, and runs deterministically', async () => {
    const inspectorSource = `
      function evaluate(inputJson) {
        const input = JSON.parse(inputJson);
        const ids = input.facts.map(f => f.factId);
        const categories = Array.from(new Set(input.facts.map(f => f.category)));
        const subjectKeys = input.subject ? Object.keys(input.subject).sort().join(',') : 'none';
        const code = [
          'count=' + input.facts.length,
          'cats=' + categories.join(','),
          'age=' + (input.subject ? String(input.subject.ageYears) : 'none'),
          'sex=' + (input.subject ? input.subject.sex : 'none'),
          'skeys=' + subjectKeys,
          'target=' + String(input.params.targetMmolL),
          'first=' + (ids[0] || ''),
        ].join('|');
        return JSON.stringify({ kind: 'classification', code });
      }
    `
    const insufficientSource = `
      function evaluate() {
        return JSON.stringify({ kind: 'unavailable', reason: 'insufficient-input' });
      }
    `

    const packDir = await createFixtureV2PackDir({
      id: 'fixture-lipid-pack',
      operators: [
        {
          id: 'inspect-facts',
          inputCategories: ['laboratory'],
          maxInputFacts: 2,
          outputKind: 'classification',
          params: [
            {
              defaultValue: 1.8,
              key: 'targetMmolL',
              maxValue: 3.4,
              minValue: 1.0,
              role: 'safety-threshold',
              tightenDirection: 'lower-is-stricter',
              unit: 'mmol/L',
              valueType: 'number',
            },
          ],
          source: inspectorSource,
          version: 1,
        },
        {
          id: 'insufficient-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'score',
          source: insufficientSource,
          version: 1,
        },
        {
          id: 'inspect-bedside',
          inputCategories: ['bedside-questionnaire'],
          maxInputFacts: 10,
          outputKind: 'classification',
          source: `
            function evaluate(inputJson) {
              const input = JSON.parse(inputJson);
              const summary = input.facts.map(f => f.itemCode.code + ':' + f.presence).sort().join(',');
              return JSON.stringify({ kind: 'classification', code: 'bedside=' + summary });
            }
          `,
          version: 1,
        },
      ],
      version: '1.0.0',
    })

    const { actor, runtime, scenario } = await bootTestRuntime({ diseasePackDirs: [packDir] })
    const patientId = uuidv7()
    const scope = { epoch: scenario.epoch, workspaceId: scenario.workspaceId }

    runtime.fhir.create(scope, {
      birthDate: '1960-05-01',
      gender: 'male',
      id: patientId,
      name: [{ text: '隐私测试患者' }],
      resourceType: 'Patient',
    })

    // 3 eligible local lab facts (maxInputFacts = 2 should deterministically keep the newest 2)
    runtime.fhir.create(scope, {
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] },
      effectiveDateTime: '2026-12-01T08:00:00+08:00',
      id: 'obs-lab-oldest',
      issued: '2026-12-01T08:10:00+08:00',
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${patientId}` },
      valueQuantity: { unit: 'mmol/L', value: 3.1 },
    })
    runtime.fhir.create(scope, {
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] },
      effectiveDateTime: '2026-12-04T08:00:00+08:00',
      id: 'obs-lab-mid',
      issued: '2026-12-04T08:10:00+08:00',
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${patientId}` },
      valueQuantity: { unit: 'mmol/L', value: 2.5 },
    })
    runtime.fhir.create(scope, {
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] },
      effectiveDateTime: '2026-12-08T08:00:00+08:00',
      id: 'obs-lab-newest',
      issued: '2026-12-08T08:10:00+08:00',
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${patientId}` },
      valueQuantity: { unit: 'mmol/L', value: 1.9 },
    })

    // Non-scorable entered-in-error lab observation (newest timestamp — must be excluded!)
    runtime.fhir.create(scope, {
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] },
      effectiveDateTime: '2026-12-09T08:00:00+08:00',
      id: 'obs-lab-eie',
      issued: '2026-12-09T08:10:00+08:00',
      resourceType: 'Observation',
      status: 'entered-in-error',
      subject: { reference: `Patient/${patientId}` },
      valueQuantity: { unit: 'mmol/L', value: 9.9 },
    })

    // Out-of-category diagnosis fact (must be excluded because operator declares only ['laboratory'])
    runtime.fhir.create(scope, {
      clinicalStatus: { coding: [{ code: 'active' }] },
      code: { coding: [{ code: 'I25.1', display: '冠心病', system: 'http://hl7.org/fhir/sid/icd-10' }] },
      id: 'cond-cad',
      recordedDate: '2026-12-09T09:00:00+08:00',
      resourceType: 'Condition',
      subject: { reference: `Patient/${patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed' }] },
    })

    // Unverified external lab fact via external visible history seam (newest timestamp — must be excluded!)
    runtime.clinicalEvidence.attachExternalVisibleHistoryReader(() => [
      {
        clinical: {
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: {
            coding: [{ code: '13457-7', display: '外院 LDL-C（未采信）', system: 'http://loinc.org' }],
          },
          effectiveDateTime: '2026-12-09T09:30:00+08:00',
          status: 'final',
          valueQuantity: { unit: 'mmol/L', value: 8.8 },
        },
        clinicalDate: '2026-12-09',
        entryId: 'ext-vis-ldl-1',
        resourceType: 'Observation',
        sourceReference: 'ExternalHospital/ext-vis-ldl-1',
        title: '外院化验 LDL-C',
      },
    ])

    // Seed bedside questionnaire answers containing one 'present' item and one 'not-asked' (null) item
    runtime.database.driver.prepare(`
      INSERT INTO bedside_questionnaire_answers (
        workspace_id, epoch, subject_kind, subject_id, patient_id, revision,
        answers_json, recorded_by_actor_id, recorded_at
      ) VALUES (?, ?, 'outpatient', 'case-bedside-1', ?, 1, ?, ?, ?)
    `).run(
      scope.workspaceId,
      scope.epoch,
      patientId,
      JSON.stringify([
        { code: 'smoking-status', textValue: 'never' },
        { booleanValue: null, code: 'family-history-cad' },
      ]),
      actor.actorId,
      '2026-12-09T09:00:00+08:00',
    )

    // Verify ledger actually contains both the unverified external fact (ineligible) AND the not-asked bedside fact
    const rawLedger = runtime.clinicalEvidence.factLedger.buildInternalLedger(
      actor,
      { id: patientId, kind: 'patient', patientId },
      { asOf: '2026-12-09T10:00:00+08:00', includeSuperseded: false },
    )
    const extFact = rawLedger.facts.find(f => f.institutionScope === 'external')
    expect(extFact).toBeDefined()
    expect(extFact!.eligibleForScoringAndRedLine).toBe(false)
    const notAskedFact = rawLedger.facts.find(f => f.category === 'bedside-questionnaire' && f.presence === 'not-asked')
    expect(notAskedFact).toBeDefined()

    // Execute operator with valid param override
    const result1 = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'inspect-facts',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      params: { targetMmolL: 1.4 },
      patientId,
    })
    expect(result1).toEqual({
      code: 'count=2|cats=laboratory|age=66|sex=male|skeys=ageYears,sex|target=1.4|first=fact:clinmesh-his-fhir:Observation:obs-lab-newest:1',
      kind: 'classification',
    })

    // Bedside operator receives the answered 'absent' (explicitly denied) item and excludes the 'not-asked' item
    const bedsideRes = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'inspect-bedside',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      patientId,
    })
    expect(bedsideRes).toEqual({
      code: 'bedside=smoking-status:absent',
      kind: 'classification',
    })

    // Repeated call returns byte-for-byte identical output
    const result2 = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'inspect-facts',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      params: { targetMmolL: 1.4 },
      patientId,
    })
    expect(result2).toEqual(result1)

    // Reject undeclared parameter and out-of-range threshold without degrading pack
    await expect(runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'inspect-facts',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      params: { unknownParam: true },
      patientId,
    })).rejects.toMatchObject({ code: 'OPERATOR_PARAM_INVALID', status: 400 })

    await expect(runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'inspect-facts',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      params: { targetMmolL: 9.9 },
      patientId,
    })).rejects.toMatchObject({ code: 'OPERATOR_PARAM_INVALID', status: 400 })

    // insufficient-input returns cleanly and does not degrade pack
    const insufficientRes = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'insufficient-op',
      packId: 'fixture-lipid-pack',
      packVersion: '1.0.0',
      patientId,
    })
    expect(insufficientRes).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    expect(runtime.diseasePacks.registry.getPackDegradation('fixture-lipid-pack', '1.0.0')).toBeUndefined()
  })

  it('immediately degrades a pack version on deterministic operator failure, exposes degradation read-only in runtime & catalog queries without persisting or altering contentHash, and isolates healthy sibling operators', async () => {
    const packDir = await createFixtureV2PackDir({
      id: 'fixture-fault-pack',
      operators: [
        {
          id: 'bad-loop-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          source: `function evaluate() { while (true) {} }`,
          version: 1,
        },
        {
          id: 'healthy-sibling-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'mmol/L', value: 2.2 }); }`,
          version: 1,
        },
      ],
      version: '1.0.0',
    })

    const { actor, databasePath, demoPassword, doctorCookie, origin, runtime } = await bootTestRuntime({
      diseasePackDirs: [packDir],
    })
    const initialContentHash = runtime.diseasePacks.registry.getEffective('fixture-fault-pack', '1.0.0').contentHash

    // Register an outpatient visit so we can query GET /api/his/v1/outpatient/cases/:caseId/disease-packs
    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        birthDate: '1965-01-01',
        gender: 'female',
        name: '算子降级测试',
        phone: '13800138000',
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      method: 'POST',
    })
    // If doctor can't create patient, create via FHIR + outpatient registration
    let patientId: string
    if (createPatientRes.status === 200) {
      const created = await createPatientRes.json() as { data: { patient: { id: string } } }
      patientId = created.data.patient.id
    } else {
      patientId = uuidv7()
      const scope = { epoch: actor.epoch, workspaceId: actor.workspaceId }
      runtime.fhir.create(scope, {
        birthDate: '1965-01-01',
        gender: 'female',
        id: patientId,
        name: [{ text: '算子降级测试' }],
        resourceType: 'Patient',
      })
    }

    // Trigger deterministic failure on bad-loop-op
    const failed = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'bad-loop-op',
      packId: 'fixture-fault-pack',
      packVersion: '1.0.0',
      patientId,
    })
    expect(failed).toEqual({ kind: 'unavailable', reason: 'operator-failed' })

    // Operator is immediately disabled and pack is marked degraded with reason & timestamp
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-fault-pack', '1.0.0', 'bad-loop-op', 1)).toBe(true)
    const degradation = runtime.diseasePacks.registry.getPackDegradation('fixture-fault-pack', '1.0.0')
    expect(degradation).toBeDefined()
    expect(degradation!.degraded).toBe(true)
    expect(degradation!.operators).toHaveLength(1)
    expect(degradation!.operators[0]!.operatorId).toBe('bad-loop-op')
    expect(degradation!.operators[0]!.operatorVersion).toBe(1)
    expect(degradation!.operators[0]!.reason).toBe('instruction-budget-exceeded')

    // contentHash is untouched
    expect(runtime.diseasePacks.registry.getEffective('fixture-fault-pack', '1.0.0').contentHash).toBe(initialContentHash)

    // Sibling healthy operator in the SAME pack continues working cleanly!
    const sibling = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'healthy-sibling-op',
      packId: 'fixture-fault-pack',
      packVersion: '1.0.0',
      patientId,
    })
    expect(sibling).toEqual({ kind: 'quantity', unit: 'mmol/L', value: 2.2 })

    // Read-only catalog query exposes degradation state
    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/disease-packs', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogRes.status).toBe(200)
    const catalog = diseasePackCatalogListSchema.parse(await catalogRes.json())
    const catalogItem = catalog.items.find(item => item.id === 'fixture-fault-pack')
    expect(catalogItem?.degradation?.degraded).toBe(true)
    expect(catalogItem?.degradation?.operators[0]?.operatorId).toBe('bad-loop-op')
    expect(catalogItem?.degradation?.operators[0]?.reason).toBe('instruction-budget-exceeded')

    // Read-only runtime bundle query also exposes degradation state
    const runtimeSummary = runtime.diseasePacks.activeRuntimeSummaryForSubject(
      actor,
      { id: 'synthetic-case-1', kind: 'outpatient', patientId },
      '2026-12-09T10:00:00+08:00',
    )
    const bundleParsed = diseasePackRuntimeBundleSchema.parse({
      activeQuestionnaireItems: runtimeSummary.activeQuestionnaireItems,
      evaluatedAt: '2026-12-09T10:00:00+08:00',
      packs: runtimeSummary.entries,
      subjectId: 'synthetic-case-1',
      subjectKind: 'outpatient',
    })
    const runtimeEntry = bundleParsed.packs.find(pack => pack.packId === 'fixture-fault-pack')
    expect(runtimeEntry?.degradation?.degraded).toBe(true)
    expect(runtimeEntry?.degradation?.operators[0]?.reason).toBe('instruction-budget-exceeded')

    // Degradation is strictly in-process (not persisted to SQLite): fresh runtime on SAME db starts clean
    await runtime.close()
    closeCallbacks.pop()
    const restarted = await bootTestRuntime({ databasePath, demoPassword, diseasePackDirs: [packDir] })
    expect(restarted.runtime.diseasePacks.registry.getPackDegradation('fixture-fault-pack', '1.0.0')).toBeUndefined()
  })

  it('disables an operator only after 3 consecutive wall-clock fallback timeouts and resets the counter on success', async () => {
    const packDir = await createFixtureV2PackDir({
      id: 'fixture-wallclock-pack',
      operators: [
        {
          id: 'slow-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          params: [
            {
              defaultValue: true,
              key: 'triggerSlow',
              role: 'localization',
              valueType: 'boolean',
            },
          ],
          source: `
            function evaluate(inputJson) {
              const input = JSON.parse(inputJson);
              if (input.params.triggerSlow) {
                let s = 0;
                for (let i = 0; i < 1000000; i++) s += i;
                return JSON.stringify({ kind: 'quantity', unit: 'u', value: s });
              }
              return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 });
            }
          `,
          version: 1,
        },
      ],
      version: '1.0.0',
    })

    let syntheticClock = 1000
    const customSandbox = new QuickJsOperatorSandbox({
      maxInterruptTicks: 100_000,
      nowMs: () => {
        syntheticClock += 30
        return syntheticClock
      },
      wallClockTimeoutMs: 50,
    })

    const { actor, runtime } = await bootTestRuntime({ diseasePackDirs: [packDir] })
    // Attach custom sandbox to a runtime service sharing the same registry & ledger
    const service = new (runtime.diseasePacks.constructor as new (opts: Record<string, unknown>) => typeof runtime.diseasePacks)({
      commands: runtime.commands,
      database: runtime.database,
      factLedger: runtime.clinicalEvidence.factLedger,
      fhir: runtime.fhir,
      operatorSandbox: customSandbox,
      outpatientContext: {
        assertCaseResponsibility: () => {},
        assertRole: () => {},
        patientAllergyCodes: () => new Set(),
        requireDoctorCase: () => {},
        virtualTime: () => '2026-12-09T10:00:00+08:00',
      },
      registry: runtime.diseasePacks.registry,
    })

    const callSlow = () => service.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'slow-op',
      packId: 'fixture-wallclock-pack',
      packVersion: '1.0.0',
      params: { triggerSlow: true },
      patientId: 'p-wall-1',
    })

    // 1st & 2nd wall-clock timeout -> unavailable, NOT disabled yet
    expect(await callSlow()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)
    expect(await callSlow()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)

    // A fast successful call resets the consecutive timeout counter
    const okRes = await service.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'slow-op',
      packId: 'fixture-wallclock-pack',
      packVersion: '1.0.0',
      params: { triggerSlow: false },
      patientId: 'p-wall-1',
    })
    expect(okRes).toEqual({ kind: 'quantity', unit: 'u', value: 1 })

    // Now require 3 fresh consecutive wall-clock timeouts to disable
    expect(await callSlow()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)
    expect(await callSlow()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)
    expect(await callSlow()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(true)
    const degradation = runtime.diseasePacks.registry.getPackDegradation('fixture-wallclock-pack', '1.0.0')
    expect(degradation?.operators[0]?.reason).toBe('wall-clock-timeout')
  })

  it('enforces in-process id@version implementation locking across pack versions and keeps private operators isolated from executePackOperator', async () => {
    const packV1 = await createFixtureV2PackDir({
      id: 'fixture-lock-pack',
      operators: [
        {
          id: 'calc-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 10 }); }`,
          version: 1,
        },
      ],
      version: '1.0.0',
    })
    // Same packId, new packVersion, SAME operator id@version=1 but DIFFERENT implementation!
    const packV2Conflict = await createFixtureV2PackDir({
      id: 'fixture-lock-pack',
      operators: [
        {
          id: 'calc-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 999 }); }`,
          version: 1,
        },
      ],
      version: '2.0.0',
    })

    let privateCalled = false
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w5-2a1-slice-'))
    tempDirs.push(dir)
    const origin = 'http://localhost'
    const demoPassword = randomUUID()
    const slice = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: randomUUID() + randomUUID(),
      chatCompletionsProvider: {
        completeJson: async () => { throw new Error('unexpected model call') },
      },
      cursorSecret: randomUUID() + randomUUID(),
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword,
      diseasePackDirs: [packV1],
      includeBuiltinDraftDiseasePacks: false,
      migrationMode: 'apply',
      skipStartupExamVerification: true,
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence'],
        privateClinicalOperators: {
          operators: [
            {
              evaluate: () => {
                privateCalled = true
                return { kind: 'quantity', unit: 'u', value: 777 }
              },
              id: 'calc-op',
              kind: 'quantity',
              version: '1',
            },
          ],
        },
      },
      trustedOrigins: [origin],
    })
    closeCallbacks.push(() => slice.close())

    const signIn = await slice.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: demoPassword }),
      headers: { 'content-type': 'application/json', origin },
      method: 'POST',
    })
    expect(signIn.status).toBe(200)
    const cookie = signIn.headers.get('set-cookie')!.split(';', 1)[0]!
    const actor = await slice.identity.resolveRequestActor(
      new Headers({ cookie }),
      'GET',
      '/api/his/v1/catalogs/disease-packs',
    )
    const clinicalEvidence = slice.resolvePort(CLINICAL_EVIDENCE_PORT)
    // Register v2 in the same process registry (same packId, conflicting op@1 hash)
    expect(clinicalEvidence.diseasePacks.registry).toBeInstanceOf(DiseasePackRegistry)
    if (clinicalEvidence.diseasePacks.registry instanceof DiseasePackRegistry) {
      clinicalEvidence.diseasePacks.registry.loadDirectory(packV2Conflict)
    }

    // Private operator port remains intact on ClinicalEvidencePort
    expect(clinicalEvidence.privateOperators).toHaveLength(1)

    // v1 succeeds via sandbox (never calling private operator!)
    const v1Result = await clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'calc-op',
      packId: 'fixture-lock-pack',
      packVersion: '1.0.0',
      patientId: 'p-lock-1',
    })
    expect(v1Result).toEqual({ kind: 'quantity', unit: 'u', value: 10 })
    expect(privateCalled).toBe(false)

    // v2 has conflicting implementation hash for calc-op@1 -> rejected, returns unavailable, marks v2 degraded
    const v2Result = await clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'calc-op',
      packId: 'fixture-lock-pack',
      packVersion: '2.0.0',
      patientId: 'p-lock-1',
    })
    expect(v2Result).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(privateCalled).toBe(false)
    const v2Deg = clinicalEvidence.diseasePacks.registry.getPackDegradation?.('fixture-lock-pack', '2.0.0')
    expect(v2Deg?.degraded).toBe(true)
    expect(v2Deg?.operators[0]?.reason).toBe('lock-mismatch')
    // v1 remains healthy and undegraded
    expect(clinicalEvidence.diseasePacks.registry.getPackDegradation?.('fixture-lock-pack', '1.0.0')).toBeUndefined()
  })
})
