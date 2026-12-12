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
  diseasePackToggleResponseSchema,
  type DiseasePackExamCase,
  type DiseasePackOperatorDeclaration,
} from '@clinmesh/contracts/disease-pack'
import { calculateCkdEpi2021Egfr } from '@clinmesh/core/clinical-scores'
import {
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import type { ActorContext } from '../src/kernel/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  DiseasePackRegistry,
  DiseasePackRuntimeService,
  DiseasePackRuntimeError,
  QuickJsOperatorSandbox,
  deriveOperatorSubject,
  resolveOperatorParams,
  selectScorableFactsForOperator,
} from '../src/modules/clinical-evidence/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from './fixtures/request-role.ts'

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
  readonly operatorChecks?: DiseasePackExamCase['operatorChecks']
  readonly platformVersionRange?: string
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
            ...(options.operatorChecks === undefined ? {} : { operatorChecks: options.operatorChecks }),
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
    platformVersionRange: options.platformVersionRange ?? '>=0.1.0 <2.0.0',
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
  readonly includeBuiltinPacks?: boolean | undefined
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
    includeBuiltinDraftDiseasePacks: options?.includeBuiltinPacks ?? false,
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

describe('平台与包算子统一宿主入口 (W5-2a2)', () => {
  it('冠心病包在真实沙箱中比较规范化血脂，保留最早与最新事实且不默认判达标', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime({ includeBuiltinPacks: true })
    const patientId = uuidv7()
    runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId })
    for (const [id, code, value, unit, effectiveDateTime] of [
      ['baseline', '1700303A', 139.212, 'mg/dL', '2026-12-01T00:00:00Z'],
      ['latest', '13457-7', 1.25, 'mmol/L', '2026-12-02T00:00:00Z'],
    ] as const) runtime.fhir.create(scenario, {
      resourceType: 'Observation', id, status: 'final', category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code, display: 'LDL-C', system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` },
      effectiveDateTime, valueQuantity: { value, unit },
    })
    const effective = runtime.workflow.diseasePacks.registry.getEffective('coronary-cad')
    const request = { context: actor, patientId, asOf: '2026-12-03T00:00:00Z', packId: 'coronary-cad', packVersion: effective.pack.manifest.version, operatorId: 'ldl-comparison', operatorVersion: 1 }
    const result = await runtime.clinicalEvidence.executePackOperator(request)
    expect(result).toMatchObject({
      kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L', delta: -2.35,
      baseline: { value: 3.6, measuredAt: '2026-12-01T00:00:00.000Z' },
      latest: { value: 1.25, measuredAt: '2026-12-02T00:00:00.000Z' },
    })
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toEqual(result)
    expect(result).not.toHaveProperty('atGoal')
    expect(result).not.toHaveProperty('targetLdlMmolL')
  })
  it('比较以纪元时间排序并以事实编号决胜；同一时点、无值和不可比较单位均不能补足第二时点', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime({ includeBuiltinPacks: true })
    const patientId = uuidv7()
    runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId })
    const add = (id: string, effectiveDateTime: string, value: number, unit = 'mmol/L') => {
      runtime.fhir.create(scenario, { resourceType: 'Specimen', id, status: 'available', subject: { reference: `Patient/${patientId}` } })
      return runtime.fhir.create(scenario, {
        resourceType: 'Observation', id, status: 'final', category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` },
        specimen: { reference: `Specimen/${id}` }, effectiveDateTime, valueQuantity: { value, unit },
      })
    }
    add('tie-b', '2026-12-01T08:00:00+08:00', 3.6)
    add('tie-a', '2026-12-01T00:00:00Z', 3.6)
    add('wrong-unit', '2026-12-02T00:00:00Z', 8, 'unknown-unit')
    runtime.fhir.create(scenario, {
      resourceType: 'Observation', id: 'no-value', status: 'final', category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code: '13457-7', system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` }, effectiveDateTime: '2026-12-02T00:00:00Z',
    })
    const request = { context: actor, patientId, asOf: '2026-12-03T00:00:00Z', packId: 'coronary-cad', packVersion: runtime.workflow.diseasePacks.registry.getEffective('coronary-cad').pack.manifest.version, operatorId: 'ldl-comparison', operatorVersion: 1 }
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    add('follow-a', '2026-12-02T01:00:00+01:00', 1.25)
    add('follow-z', '2026-12-02T00:00:00Z', 1.25)
    const result = await runtime.clinicalEvidence.executePackOperator(request)
    expect(result).toMatchObject({ kind: 'comparison', baseline: { factId: expect.stringContaining('tie-a'), value: 3.6 }, latest: { factId: expect.stringContaining('follow-z'), value: 1.25 }, delta: -2.35 })
  })

  it('趋势先选择目标项目，再按上限截取，2000 条较新的其他项目不能挤掉目标点', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime()
    const patientId = uuidv7()
    runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId })
    const asOf = '2026-12-04T00:00:00Z'
    const createObservation = (id: string, code: string, value: number, effectiveDateTime: string) => runtime.fhir.create(scenario, {
      resourceType: 'Observation', id, status: 'final', category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ code, display: code, system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` },
      effectiveDateTime, valueQuantity: { value, unit: 'mmol/L' },
    })
    createObservation('target-0', '13457-7', 2, '2026-12-01T00:00:00Z')
    createObservation('target-1', '13457-7', 4, '2026-12-02T00:00:00Z')
    const request = { context: actor, patientId, asOf, operatorId: 'trend-slope', operatorVersion: 1, params: { itemCode: '13457-7' } }
    const expected = { kind: 'trend', points: 2, slopePerYear: 730, unit: 'mmol/L' }
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toEqual(expected)
    runtime.database.driver.transaction(() => {
      for (let i = 0; i < 2000; i++) createObservation(`other-${i}`, '2093-3', 3.9, '2026-12-03T00:00:00Z')
    })()
    const ledger = runtime.clinicalEvidence.factLedger.buildInternalLedger(actor, { id: patientId, kind: 'patient', patientId }, { asOf, includeSuperseded: false })
    expect(ledger.facts.filter(f => f.eligibleForScoringAndRedLine && f.category === 'laboratory')).toHaveLength(2002)
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toEqual(expected)
    expect(await runtime.clinicalEvidence.executePackOperator({ ...request, params: { itemCode: '1700303A' } })).toEqual(expected)
  })

  it('ASCVD 宿主保留真实总账的在用药事实，并使用治疗前 LDL 基线', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime()
    const patientId = uuidv7()
    runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId, birthDate: '1974-01-01', gender: 'female' })
    const observation = (id: string, code: string, value: number, unit: string, effectiveDateTime = '2026-12-09T00:00:00Z', category = 'laboratory') => runtime.fhir.create(scenario, {
      resourceType: 'Observation', id, status: 'final', category: [{ coding: [{ code: category }] }],
      code: { coding: [{ code, display: code, system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` },
      effectiveDateTime, valueQuantity: { value, unit },
    })
    observation('ascvd-scr', '2160-0', 0.8, 'mg/dL')
    observation('ascvd-ldl', '13457-7', 2.1, 'mmol/L')
    observation('ascvd-tc', '2093-3', 3.9, 'mmol/L')
    observation('ascvd-hdl', '2085-9', 1.3, 'mmol/L')
    observation('ascvd-sbp', '8480-6', 122, 'mmHg', undefined, 'vital-sign')
    observation('ascvd-dbp', '8462-4', 78, 'mmHg', undefined, 'vital-sign')
    runtime.database.driver.prepare(`INSERT INTO bedside_questionnaire_answers (
      workspace_id, epoch, subject_kind, subject_id, patient_id, revision, answers_json, recorded_by_actor_id, recorded_at
    ) VALUES (?, ?, 'outpatient', 'ascvd-case', ?, 1, ?, ?, ?)`).run(
      actor.workspaceId, actor.epoch, patientId, JSON.stringify([{ code: 'smoking-status', textValue: 'never' }]), actor.actorId, '2026-12-09T00:00:00Z',
    )
    const request = { context: actor, patientId, asOf: '2026-12-10T00:00:00Z', operatorId: 'ascvd-ldl-target', operatorVersion: 1 }
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toMatchObject({ kind: 'score', band: 'low', value: 3.4, inputsMissing: [] })
    runtime.fhir.create(scenario, {
      resourceType: 'MedicationRequest', id: 'ascvd-statin', status: 'active', intent: 'order', authoredOn: '2026-12-05T00:00:00Z',
      subject: { reference: `Patient/${patientId}` }, medication: { concept: { coding: [{ code: 'atorvastatin', display: '阿托伐他汀', system: 'test' }] } },
    })
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    observation('ascvd-baseline', '13457-7', 5.2, 'mmol/L', '2026-12-01T00:00:00Z')
    expect(await runtime.clinicalEvidence.executePackOperator(request)).toMatchObject({ kind: 'score', band: 'high', value: 2.6, inputsMissing: [] })
  })

  it('ASCVD/TIMI 真实用药总账区分取消、停用、完成、过期与当前治疗，旧高 LDL 不污染未治疗结果', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime()
    for (const state of ['cancelled', 'stopped', 'completed', 'expired', 'active'] as const) {
      const patientId = uuidv7()
      runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId, birthDate: '1974-01-01', gender: 'female' })
      const observation = (id: string, code: string, value: number, unit: string, time = '2026-12-09T00:00:00Z', category = 'laboratory') => runtime.fhir.create(scenario, {
        resourceType: 'Observation', id: `${state}-${id}`, status: 'final', category: [{ coding: [{ code: category }] }],
        code: { coding: [{ code, system: 'http://loinc.org' }] }, subject: { reference: `Patient/${patientId}` },
        effectiveDateTime: time, valueQuantity: { value, unit }, ...(code === '89579-7' ? { interpretation: [{ coding: [{ code: 'N' }] }] } : {}),
      })
      observation('scr', '2160-0', 0.8, 'mg/dL')
      observation('ldl', '13457-7', 2.1, 'mmol/L')
      observation('tc', '2093-3', 3.9, 'mmol/L')
      observation('hdl', '2085-9', 1.3, 'mmol/L')
      observation('sbp', '8480-6', 122, 'mmHg', undefined, 'vital-sign')
      observation('dbp', '8462-4', 78, 'mmHg', undefined, 'vital-sign')
      observation('troponin', '89579-7', 1, 'ng/L')
      runtime.fhir.create(scenario, {
        resourceType: 'Condition', id: `${state}-htn`, clinicalStatus: { coding: [{ code: 'active' }] },
        verificationStatus: { coding: [{ code: 'confirmed' }] }, code: { coding: [{ code: 'I10' }] },
        recordedDate: '2026-12-09T00:00:00Z', subject: { reference: `Patient/${patientId}` },
      })
      runtime.database.driver.prepare(`INSERT INTO bedside_questionnaire_answers (
        workspace_id, epoch, subject_kind, subject_id, patient_id, revision, answers_json, recorded_by_actor_id, recorded_at
      ) VALUES (?, ?, 'outpatient', ?, ?, 1, ?, ?, ?)`).run(
        actor.workspaceId, actor.epoch, `${state}-case`, patientId, JSON.stringify([
          { code: 'smoking-status', textValue: 'current' },
          ...['family-history-premature-cad', 'known-coronary-stenosis-ge-50', 'aspirin-used-last-7-days', 'st-segment-deviation'].map(code => ({ code, booleanValue: false })),
          { code: 'angina-episodes-24h', numberValue: 0 },
        ]), actor.actorId, '2026-12-09T00:00:00Z',
      )
      runtime.fhir.create(scenario, {
        resourceType: 'MedicationRequest', id: `${state}-statin`, status: state === 'expired' ? 'active' : state, intent: 'order',
        authoredOn: state === 'active' || state === 'cancelled' ? '2026-12-05T00:00:00Z' : '2026-09-01T00:00:00Z',
        ...(state === 'active' || state === 'cancelled' ? {} : { effectiveDosePeriod: { start: '2026-09-01T00:00:00Z', end: '2026-09-10T00:00:00Z' } }),
        subject: { reference: `Patient/${patientId}` }, medication: { concept: { coding: [{ code: 'atorvastatin', display: '阿托伐他汀', system: 'test' }] } },
      })
      const request = { context: actor, patientId, asOf: '2026-12-10T00:00:00Z', operatorVersion: 1 }
      const untreatedAscvd = { kind: 'score', band: 'low', value: 3.4, inputsMissing: [] }
      expect(await runtime.clinicalEvidence.executePackOperator({ ...request, operatorId: 'ascvd-ldl-target' }), state).toMatchObject(
        state === 'active' ? { kind: 'unavailable', reason: 'insufficient-input' } : untreatedAscvd,
      )
      observation('baseline', '13457-7', 5.2, 'mmol/L', '2026-12-01T00:00:00Z')
      expect(await runtime.clinicalEvidence.executePackOperator({ ...request, operatorId: 'ascvd-ldl-target' }), state).toMatchObject(
        state === 'active' ? { kind: 'score', band: 'high', value: 2.6, inputsMissing: [] } : untreatedAscvd,
      )
      runtime.fhir.create(scenario, {
        resourceType: 'Condition', id: `${state}-acs`, clinicalStatus: { coding: [{ code: 'active' }] },
        verificationStatus: { coding: [{ code: 'confirmed' }] }, code: { coding: [{ code: 'I21.4' }] },
        recordedDate: '2026-12-09T00:00:00Z', subject: { reference: `Patient/${patientId}` },
      })
      expect(await runtime.clinicalEvidence.executePackOperator({ ...request, operatorId: 'timi-ua-nstemi' }), state).toMatchObject({
        kind: 'score', band: 'low', value: state === 'active' ? 1 : 0, inputsMissing: [],
      })
    }
  })

  it('完成的 PCI/CABG 经真实 Procedure 总账进入 ASCVD 二级预防，未完成操作不进入', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime()
    for (const [index, code, status] of [[0, '36.0700', 'completed'], [1, '36.1000', 'completed'], [2, '36.0700', 'in-progress']] as const) {
      const patientId = uuidv7()
      runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId, birthDate: '1974-01-01', gender: 'female' })
      runtime.fhir.createProjection(scenario, {
        resourceType: 'Procedure', id: `revascularization-${index}`, status, code: { coding: [{ code }] },
        subject: { reference: `Patient/${patientId}` }, performedDateTime: '2026-12-01T00:00:00Z',
      })
      expect(await runtime.clinicalEvidence.executePackOperator({
        context: actor, patientId, asOf: '2026-12-10T00:00:00Z', operatorId: 'ascvd-ldl-target', operatorVersion: 1,
      })).toMatchObject(status === 'completed' ? { kind: 'score', band: 'very-high', value: 1.8 } : { kind: 'unavailable', reason: 'insufficient-input' })
    }
  })

  it('平台公式直接执行与包内公式引用一致，采用宿主主体及可评分规范化事实', async () => {
    const { actor, runtime, scenario } = await bootTestRuntime({ diseasePackDirs: [join(import.meta.dirname, '../disease-packs/coronary-cad')] })
    const patientId = uuidv7()
    runtime.fhir.create(scenario, { resourceType: 'Patient', id: patientId, birthDate: '1960-05-01', gender: 'female' })
    runtime.fhir.create(scenario, {
      resourceType: 'Observation', id: 'platform-creatinine', status: 'corrected',
      category: [{ coding: [{ code: 'laboratory' }] }],
      code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: '肌酐' }] },
      effectiveDateTime: '2026-12-09T08:00:00+08:00', issued: '2026-12-09T08:10:00+08:00',
      subject: { reference: `Patient/${patientId}` }, valueQuantity: { unit: 'umol/L', value: 106.08 },
    })
    const request = { asOf: '2026-12-09T10:00:00+08:00', context: actor, operatorId: 'ckd-epi-2021', operatorVersion: 1, patientId }
    const direct = calculateCkdEpi2021Egfr({ ageYears: 66, sex: 'female', serumCreatinine: { unit: 'umol/L', value: 106.08 } })
    const result = await runtime.clinicalEvidence.executePackOperator(request)
    expect(result).toMatchObject({ kind: 'score', band: direct.tierCode, value: direct.value, inputsMissing: [] })
    expect(await runtime.clinicalEvidence.executePackOperator({ ...request, packId: 'coronary-cad', packVersion: runtime.diseasePacks.registry.getEffective('coronary-cad').pack.manifest.version })).toEqual(result)
    expect(await runtime.clinicalEvidence.executePackOperator({ ...request, operatorId: 'trend-slope', params: { itemCode: '2160-0' } })).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    await expect(runtime.clinicalEvidence.executePackOperator({ ...request, operatorVersion: 99 })).rejects.toMatchObject({ code: 'DISEASE_PACK_OPERATOR_NOT_FOUND' })
    await expect(runtime.clinicalEvidence.executePackOperator({ ...request, params: { injectedAge: 10 } })).rejects.toMatchObject({ code: 'OPERATOR_PARAM_INVALID' })
  })
})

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

  it('orders null effectiveAt facts deterministically after dated facts and by factId regardless of input order', () => {
    const nullB = makeSyntheticClinicalFact({ effectiveAt: null, factId: 'f-null-b' })
    const nullA = makeSyntheticClinicalFact({ effectiveAt: null, factId: 'f-null-a' })
    const dated = makeSyntheticClinicalFact({ effectiveAt: '2026-12-01T08:00:00+08:00', factId: 'f-dated-z' })

    // Only null effectiveAt facts: forward vs reversed order must yield identical result even when truncating to 1
    const onlyNullForward = selectScorableFactsForOperator([nullB, nullA], {
      inputCategories: ['laboratory'],
      maxInputFacts: 1,
    })
    const onlyNullReversed = selectScorableFactsForOperator([nullA, nullB], {
      inputCategories: ['laboratory'],
      maxInputFacts: 1,
    })
    expect(onlyNullForward.map(f => f.factId)).toEqual(['f-null-a'])
    expect(onlyNullReversed.map(f => f.factId)).toEqual(['f-null-a'])

    // Mixed dated + null facts: dated always precedes null, then null sorted by factId ascending
    const mixedForward = selectScorableFactsForOperator([nullB, dated, nullA], {
      inputCategories: ['laboratory'],
      maxInputFacts: 2,
    })
    const mixedReversed = selectScorableFactsForOperator([nullA, dated, nullB], {
      inputCategories: ['laboratory'],
      maxInputFacts: 2,
    })
    expect(mixedForward.map(f => f.factId)).toEqual(['f-dated-z', 'f-null-a'])
    expect(mixedReversed.map(f => f.factId)).toEqual(['f-dated-z', 'f-null-a'])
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
    const operators = new DiseasePackRuntimeService({
      commands: runtime.commands, database: runtime.database, fhir: runtime.fhir,
      factLedger: runtime.clinicalEvidence.factLedger, registry: runtime.diseasePacks.registry,
      operatorSandbox: new QuickJsOperatorSandbox({ nowMs: () => 0, cpuTimeMs: () => 0 }),
      outpatientContext: {
        assertCaseResponsibility: () => {}, assertRole: () => {}, patientAllergyCodes: () => new Set(),
        requireDoctorCase: () => {}, virtualTime: () => '2026-12-09T10:00:00+08:00',
      },
    })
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
        { code: 'prior-bleeding-history', presence: 'unknown' },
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
    expect(rawLedger.facts.find(f => f.presence === 'unknown')).toMatchObject({
      eligibleForScoringAndRedLine: false,
      value: { normalizedValue: null },
    })

    // Execute operator with valid param override
    const result1 = await operators.executePackOperator({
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
    const bedsideRes = await operators.executePackOperator({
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
    const result2 = await operators.executePackOperator({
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
    const insufficientRes = await operators.executePackOperator({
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
      platformVersionRange: '>=0.0.0 <2.0.0',
      operatorChecks: [
        { operatorId: 'bad-loop-op', operatorVersion: 1, expected: { kind: 'quantity', unit: 'mmol/L', value: 1 } },
        { operatorId: 'healthy-sibling-op', operatorVersion: 1, expected: { kind: 'quantity', unit: 'mmol/L', value: 2.2 } },
      ],
      operators: [
        {
          id: 'bad-loop-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          params: [{ key: 'mode', valueType: 'string', role: 'localization', defaultValue: 'normal' }],
          source: `function evaluate(json) { if (JSON.parse(json).params.mode === 'spin') while (true) {}; return JSON.stringify({ kind: 'quantity', unit: 'mmol/L', value: 1 }); }`,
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

    const signInAs = async (email: string) => {
      const res = await runtime.app.request('/api/auth/sign-in/email', {
        body: JSON.stringify({ email, password: demoPassword }),
        headers: { 'content-type': 'application/json', origin },
        method: 'POST',
      })
      expect(res.status).toBe(200)
      const cookie = res.headers.get('set-cookie')!.split(';', 1)[0]!
      await rememberCookiePractitionerRole(runtime, cookie)
      return cookie
    }
    await rememberCookiePractitionerRole(runtime, doctorCookie)
    const registrarCookie = await signInAs('registrar@demo.clinmesh.local')
    const triageCookie = await signInAs('triage@demo.clinmesh.local')

    const createdPatientRes = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1965-01-01',
          gender: 'female',
          identifier: `SYN-W5-2A1-${randomUUID()}`,
          name: '算子降级测试',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...practitionerRoleHeader(registrarCookie),
      },
      method: 'POST',
    })
    expect(createdPatientRes.status).toBe(200)
    const createdPatient = createPatientResponseSchema.parse(await createdPatientRes.json()).data.patient
    const patientId = createdPatient.id

    const regCatalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(regCatalogRes.status).toBe(200)
    const regCatalog = registrationCatalogSchema.parse(await regCatalogRes.json())
    const regRes = await runtime.app.request('/api/his/v1/registrations/actions/register', {
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patientId}`]: createdPatient.versionId },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...practitionerRoleHeader(registrarCookie),
      },
      method: 'POST',
    })
    expect(regRes.status).toBe(200)
    const registered = registrationResponseSchema.parse(await regRes.json()).data

    const triageRes = await runtime.app.request(`/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '1',
          [`Task/${registered.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-2',
          bloodPressure: { diastolicMmHg: 78, systolicMmHg: 126 },
          chiefComplaint: '胸闷复诊',
          heightCm: 165,
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
          weightKg: 60,
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: triageCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...practitionerRoleHeader(triageCookie),
      },
      method: 'POST',
    })
    expect(triageRes.status).toBe(200)
    const triaged = triageResponseSchema.parse(await triageRes.json()).data

    const startRes = await runtime.app.request(`/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: triaged.encounterVersion,
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        input: {},
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...practitionerRoleHeader(doctorCookie),
      },
      method: 'POST',
    })
    expect(startRes.status).toBe(200)
    startVisitResponseSchema.parse(await startRes.json())

    const queueRes = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: doctorCookie },
    })
    expect(queueRes.status).toBe(200)
    const caseId = doctorQueueSchema.parse(await queueRes.json()).items.find(row => row.encounterId === registered.encounterId)!.caseId

    const installed = await installAndEnableFixturePack(runtime, await signInAs('admin@demo.clinmesh.local'), packDir)
    expect(installed.installed.version.examResult.passed).toBe(true)

    // Trigger deterministic failure on bad-loop-op
    const failed = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'bad-loop-op',
      params: { mode: 'spin' },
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

    // Read-only outpatient runtime HTTP query exposes degradation state
    const outpatientPacksRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, {
      headers: { cookie: doctorCookie },
    })
    expect(outpatientPacksRes.status).toBe(200)
    const outpatientBundle = diseasePackRuntimeBundleSchema.parse(await outpatientPacksRes.json())
    const runtimeEntry = outpatientBundle.packs.find(pack => pack.packId === 'fixture-fault-pack')
    expect(runtimeEntry?.degradation?.degraded).toBe(true)
    expect(runtimeEntry?.degradation?.operators[0]?.reason).toBe('instruction-budget-exceeded')

    // Toggle command MUST NOT include degradation in command response or persist it into SQLite command_receipt!
    const toggleIdempotencyKey = `toggle-no-degradation-${randomUUID()}`
    const toggleRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/fixture-fault-pack/toggle`, {
      body: JSON.stringify({
        input: {
          note: '手动启用以验证回执不持久化降级状态',
          expectedVersion: 0,
          overrideMode: 'enabled',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': toggleIdempotencyKey,
        origin,
        ...practitionerRoleHeader(doctorCookie),
      },
      method: 'POST',
    })
    expect(toggleRes.status).toBe(200)
    const toggleJson = await toggleRes.json()
    const toggleParsed = diseasePackToggleResponseSchema.parse(toggleJson)
    expect('degradation' in toggleParsed.data).toBe(false)

    // Inspect SQLite command_receipt.response_json directly to guarantee zero persistence of degradation
    const receiptRow = runtime.database.driver.prepare(`
      SELECT response_json FROM command_receipt WHERE idempotency_key = ?
    `).get(toggleIdempotencyKey) as { response_json: string } | undefined
    expect(receiptRow).toBeDefined()
    expect(receiptRow!.response_json).not.toContain('"degradation"')

    // Idempotent replay of the toggle command must also omit degradation
    const replayRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/fixture-fault-pack/toggle`, {
      body: JSON.stringify({
        input: {
          note: '手动启用以验证回执不持久化降级状态',
          expectedVersion: 0,
          overrideMode: 'enabled',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': toggleIdempotencyKey,
        origin,
        ...practitionerRoleHeader(doctorCookie),
      },
      method: 'POST',
    })
    expect(replayRes.status).toBe(200)
    const replayParsed = diseasePackToggleResponseSchema.parse(await replayRes.json())
    expect('degradation' in replayParsed.data).toBe(false)

    // contentHash remains unchanged after toggle & degradation
    expect(runtime.diseasePacks.registry.getEffective('fixture-fault-pack', '1.0.0').contentHash).toBe(initialContentHash)

    // Degradation is strictly in-process (not persisted to SQLite): fresh runtime on SAME db starts clean
    await runtime.close()
    closeCallbacks.pop()
    const restarted = await bootTestRuntime({ databasePath, demoPassword, diseasePackDirs: [packDir] })
    expect(restarted.runtime.diseasePacks.registry.getPackDegradation('fixture-fault-pack', '1.0.0')).toBeUndefined()
  })

  it.each(['cpu-budget-exceeded', 'wall-clock-timeout'] as const)('disables an operator only after 3 consecutive %s failures and resets on success or input-too-large', async reason => {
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
              defaultValue: 'small',
              key: 'payload',
              role: 'localization',
              valueType: 'string',
            },
          ],
          source: `
            function evaluate(json) {
              if (JSON.parse(json).params.payload === 'spin') while (true) {}
              return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 });
            }
          `,
          version: 1,
        },
      ],
      version: '1.0.0',
    })

    let injectStall = false
    let syntheticClock = 1000
    let syntheticCpu = 1000
    const customSandbox = new QuickJsOperatorSandbox({
      maxInputJsonBytes: 256,
      maxInterruptTicks: 100_000,
      nowMs: () => {
        if (injectStall && reason === 'wall-clock-timeout') syntheticClock += 200
        return syntheticClock
      },
      cpuTimeMs: () => {
        if (injectStall && reason === 'cpu-budget-exceeded') syntheticCpu += 60
        return syntheticCpu
      },
    })

    const { actor, runtime } = await bootTestRuntime({ diseasePackDirs: [packDir] })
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

    const invoke = (payload = injectStall ? 'spin' : 'ok') => service.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'slow-op',
      packId: 'fixture-wallclock-pack',
      packVersion: '1.0.0',
      params: { payload },
      patientId: 'p-wall-1',
    })

    // Warm bytecode cache with a fast successful call
    expect(await invoke()).toEqual({ kind: 'quantity', unit: 'u', value: 1 })

    // A single timeout rejects this call without disabling the operator.
    injectStall = true
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)

    // Next normal call succeeds and resets streak
    injectStall = false
    expect(await invoke()).toEqual({ kind: 'quantity', unit: 'u', value: 1 })

    // Two timing failures followed by input-too-large must reset the streak.
    injectStall = true
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)

    // input-too-large interrupts the streak and must NOT disable the operator
    injectStall = false
    expect(await invoke('x'.repeat(400))).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)

    // After input-too-large reset, 2 more timeouts still do NOT disable; only the 3rd truly consecutive timeout disables!
    injectStall = true
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(false)
    expect(await invoke()).toEqual({ kind: 'unavailable', reason: 'operator-failed' })
    expect(runtime.diseasePacks.registry.isOperatorDisabled('fixture-wallclock-pack', '1.0.0', 'slow-op', 1)).toBe(true)
    const degradation = runtime.diseasePacks.registry.getPackDegradation('fixture-wallclock-pack', '1.0.0')
    expect(degradation?.operators[0]?.reason).toBe(reason)
  })

  it('does not let an in-memory raw pack without verified artifact bytes pre-occupy the process operator lock', async () => {
    const verifiedPackDir = await createFixtureV2PackDir({
      id: 'fixture-raw-lock-pack',
      operators: [
        {
          id: 'real-op',
          inputCategories: ['laboratory'],
          maxInputFacts: 10,
          outputKind: 'quantity',
          source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 42 }); }`,
          version: 1,
        },
      ],
      version: '2.0.0',
    })

    const { actor, runtime } = await bootTestRuntime()
    // Register an in-memory pack (no verified artifact bytes) claiming real-op@1 with a bogus sha256
    runtime.diseasePacks.registry.registerRawPack({
      examSuite: {
        cases: [{
          caseId: 'raw-pos-1',
          expectedActive: true,
          facts: [{ category: 'diagnosis', code: 'I25.1', display: '冠心病' }],
          titleZh: '正例',
        }],
        passThreshold: 1,
      },
      inapplicablePopulations: [],
      manifest: {
        dependencies: [],
        formatVersion: 2,
        id: 'fixture-raw-lock-pack',
        operators: [
          {
            entryFile: 'operators/real-op-v1.js',
            id: 'real-op',
            inputCategories: ['laboratory'],
            maxInputFacts: 10,
            outputKind: 'quantity',
            params: [],
            sha256: 'f'.repeat(64),
            version: 1,
          },
        ],
        packType: 'recognition',
        platformVersionRange: '>=0.1.0 <2.0.0',
        publisher: 'clinmesh-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'cardiology',
        status: 'active',
        supportedTasks: ['early-triage-recognition'],
        terminologyDependencies: [],
        titleEn: 'Raw Unverified Pack',
        titleZh: '内存未核验包',
        version: '1.0.0',
      },
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '测试',
        id: 'raw-card',
        summaryZh: '测试',
        titleZh: '测试',
      },
      toolPolicy: { allowedTools: ['outpatient.disease-packs.read'], forbiddenActions: [] },
      triggers: [
        {
          anchors: [{ category: 'diagnosis', conceptCodes: ['I25.1'] }],
          condition: { category: 'diagnosis', itemCodes: ['I25.1'], kind: 'fact', presence: 'present', requireEligible: true },
          id: 'dx-trigger',
        },
      ],
    })

    // Now load the real verified artifact for v2.0.0; it must NOT be rejected by the unverified raw pack's sha256
    runtime.diseasePacks.registry.loadDirectory(verifiedPackDir)
    const result = await runtime.clinicalEvidence.executePackOperator({
      asOf: '2026-12-09T10:00:00+08:00',
      context: actor,
      operatorId: 'real-op',
      packId: 'fixture-raw-lock-pack',
      packVersion: '2.0.0',
      patientId: 'p-raw-lock-1',
    })
    expect(result).toEqual({ kind: 'quantity', unit: 'u', value: 42 })
    expect(runtime.diseasePacks.registry.getPackDegradation('fixture-raw-lock-pack', '2.0.0')).toBeUndefined()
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
