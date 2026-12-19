import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fhirBundleSchema } from '@clinmesh/contracts/fhir'
import {
  doctorCaseDetailSchema,
  examinationRequestSchema,
  imagingRequestDraftResponseSchema,
  issueImagingRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  pathologyRequestDraftResponseSchema,
  registrationCatalogSchema,
  scenarioStateSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema, inpatientDetailSchema, inpatientListSchema } from '@clinmesh/contracts/inpatient'
import { inpatientAngiographyReportsSchema } from '@clinmesh/contracts/inpatient-angiography'
import { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import {
  authoredCasePackPrepareResponseSchema,
  authoredCasePackSummarySchema,
  inpatientPciDataResponseSchema,
  pciCaseSourceResponseSchema,
  startSyntheticInpatientCaseResponseSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import { inpatientSurgeryCatalogSchema, inpatientSurgeryResponseSchema } from '@clinmesh/contracts/inpatient-surgery'
import {
  administratorCaseTruthSchema,
  patientPersonaRevisionListSchema,
  startSyntheticCaseResultSchema,
  syntheticPatientProfileListSchema,
} from '@clinmesh/contracts/scenario'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyRepositoryPackageBoundaries } from './fixtures/package-boundaries.ts'
import {
  InTransactionHookRegistry,
  ModuleGraphError,
  ModuleHost,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  CASE_SIMULATION_PORT,
  GoldenCaseCompileError,
  GoldenCaseCompiler,
  ScenarioDataError,
  buildFixedPciCaseSource,
  compileGoldenCase,
  compileGoldenCasePack,
  compiledCardiorenalAuthoredCasePack,
  createCaseSimulationModule,
  type CaseSimulationPort,
} from '../src/modules/case-simulation/index.ts'
import {
  DIAGNOSTIC_SIMULATION_RESOLVER_PORT,
  DIAGNOSTICS_OUTBOX_HANDLER_KINDS,
} from '../src/modules/diagnostics/index.ts'
import { PHARMACY_OUTBOX_HANDLER_KINDS } from '../src/modules/pharmacy/index.ts'
import {
  createClinicalEvidenceModule,
  createUnconnectedExternalEvidenceSourceProvider,
  type ClinicalEvidencePort,
  type DiseasePackDeclarationReadPort,
} from '../src/modules/clinical-evidence/index.ts'
import {
  CANONICAL_MODULE_CATALOG,
  createDataGovernanceModule,
  type DataGovernancePort,
} from '../src/modules/data-governance/index.ts'
import {
  createHospitalCatalogModule,
  type HospitalPackService,
} from '../src/modules/hospital-catalog/index.ts'
import { createIdentityModule, type IdentityPort } from '../src/modules/identity/index.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  caseBundle,
  createImagingRuntime,
  generateCase,
  lungCancer,
  mutation as fixtureMutation,
  prepareImaging,
  signIn as fixtureSignIn,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import {
  breastCaseBundle,
  preparePathology,
  receptorPositive,
} from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function createProxyStub<T extends object>(portName: string, overrides: Partial<T> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver)
      }
      if (typeof prop === 'symbol') return undefined
      return () => {
        throw new Error(`Stub ${portName}.${prop} not implemented for standalone boot test`)
      }
    },
  })
}

function createStubCaseSimulationPort(): CaseSimulationPort {
  return createProxyStub<CaseSimulationPort>('CaseSimulationPort')
}

function extractSqlTableIdentifiers(source: string): string[] {
  const tables = new Set<string>()
  const pattern = /\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z][a-z0-9_]*)\b/gi
  for (const match of source.matchAll(pattern)) {
    // json_each(...) 是 SQLite 表值函数，同名实体表仍按原规则检查。
    if (/^(?:FROM|JOIN)\s+json_each$/i.test(match[0]) && /^\s*\(/.test(source.slice(match.index + match[0].length))) continue
    const candidate = match[1]?.toLowerCase()
    if (
      candidate !== undefined
      && candidate !== 'select'
      && candidate !== 'set'
      && candidate !== 'values'
      && candidate !== 'where'
      && candidate !== 'new'
      && candidate !== 'old'
      && candidate !== 'sqlite_master'
    ) {
      tables.add(candidate)
    }
  }
  return [...tables].sort()
}

function buildMinimalFhirBundle(input: {
  readonly format: 'fhir-r4-bundle' | 'fhir-r5-bundle'
  readonly patientId: string
  readonly priorDiagnosisCode: string
  readonly priorDiagnosisDisplay: string
  readonly indexDiagnosisCode: string
  readonly indexDiagnosisDisplay: string
}) {
  const patientRef = `urn:uuid:${input.patientId}`
  const priorEncRef = `urn:uuid:enc-prior-${input.patientId}`
  const indexEncRef = `urn:uuid:enc-index-${input.patientId}`
  const periodKey = input.format === 'fhir-r5-bundle' ? 'actualPeriod' : 'period'

  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        fullUrl: patientRef,
        resource: {
          resourceType: 'Patient',
          id: input.patientId,
          gender: 'male',
          birthDate: '1965-05-12',
          name: [{ text: '合成测试病例' }],
        },
      },
      {
        fullUrl: priorEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-prior-${input.patientId}`,
          status: 'finished',
          subject: { reference: patientRef },
          [periodKey]: {
            start: '2025-11-10T09:00:00+08:00',
            end: '2025-11-10T09:30:00+08:00',
          },
          type: [{ text: '门诊既往随访' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-prior-${input.patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-prior-${input.patientId}`,
          subject: { reference: patientRef },
          encounter: { reference: priorEncRef },
          recordedDate: '2025-11-10T09:10:00+08:00',
          code: {
            coding: [{
              system: 'http://hl7.org/fhir/sid/icd-10',
              code: input.priorDiagnosisCode,
              display: input.priorDiagnosisDisplay,
            }],
            text: input.priorDiagnosisDisplay,
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-prior-${input.patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-prior-${input.patientId}`,
          status: 'final',
          subject: { reference: patientRef },
          encounter: { reference: priorEncRef },
          effectiveDateTime: '2025-11-10T09:15:00+08:00',
          code: {
            coding: [{
              system: 'http://loinc.org',
              code: '8480-6',
              display: 'Systolic blood pressure',
            }],
            text: '既往收缩压',
          },
          valueQuantity: {
            value: 146,
            unit: 'mmHg',
            system: 'http://unitsofmeasure.org',
            code: 'mm[Hg]',
          },
        },
      },
      {
        fullUrl: indexEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-index-${input.patientId}`,
          status: 'finished',
          subject: { reference: patientRef },
          [periodKey]: {
            start: '2026-06-01T10:00:00+08:00',
            end: '2026-06-01T10:45:00+08:00',
          },
          type: [{ text: '本次门诊就诊' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-index-${input.patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-index-${input.patientId}`,
          subject: { reference: patientRef },
          encounter: { reference: indexEncRef },
          recordedDate: '2026-06-01T10:15:00+08:00',
          code: {
            coding: [{
              system: 'http://hl7.org/fhir/sid/icd-10',
              code: input.indexDiagnosisCode,
              display: input.indexDiagnosisDisplay,
            }],
            text: input.indexDiagnosisDisplay,
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-index-${input.patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-index-${input.patientId}`,
          status: 'final',
          subject: { reference: patientRef },
          encounter: { reference: indexEncRef },
          effectiveDateTime: '2026-06-01T10:20:00+08:00',
          code: {
            coding: [{
              system: 'http://loinc.org',
              code: '6690-2',
              display: 'Leukocytes [#/volume] in Blood by Automated count',
            }],
            text: '本次白细胞计数',
          },
          valueQuantity: {
            value: 11.4,
            unit: '10*9/L',
            system: 'http://unitsofmeasure.org',
            code: '10*9/L',
          },
        },
      },
    ],
  }
}

describe('M4a Case Simulation module (modules/case-simulation)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()
      if (cleanup !== undefined) await cleanup()
    }
  })

  async function createRuntime(overrides: Partial<CreateClinMeshRuntimeOptions> = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m4a-sim-'))
    const password = 'Synthetic-Demo-Password-2026!'
    const databasePath = join(directory, 'hospital.sqlite')
    const options: CreateClinMeshRuntimeOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: randomUUID() + randomUUID(),
      cursorSecret: randomUUID() + randomUUID(),
      databasePath,
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      ...overrides,
    }
    const runtime = await createClinMeshRuntime(options)
    cleanups.push(async () => {
      await runtime.close()
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    async function login(role: string): Promise<string> {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${role}@demo.clinmesh.local`, password }),
      })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')!.split(';', 1)[0]!
    }

    function mutate(
      cookie: string,
      path: string,
      body: unknown,
      method = 'POST',
      key = randomUUID(),
      origin = 'http://localhost',
    ) {
      return runtime.app.request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': key,
          origin,
        },
        body: JSON.stringify(body),
      })
    }

    return { databasePath, directory, login, mutate, options, password, runtime }
  }

  it('enforces pure domain/, strict 24-table SQL ownership in infra/ only, zero sim/synthetic routes in app.ts, and zero inline outbox/Synthea legacy in runtime.ts', () => {
    // 1. Repository boundary verification gate passes cleanly
    const repoRoot = resolve(SERVER_SRC_DIR, '../../..')
    const boundaryResult = verifyRepositoryPackageBoundaries(repoRoot)
    expect(boundaryResult.errors).toEqual([])
    expect(boundaryResult.checkedFiles).toBeGreaterThan(500)

    // 2. Pure domain/: ZERO Hono, React, SQLite/Drizzle, node:fs, node:process, env access
    const domainFiles = globSync('**/*.ts', {
      cwd: resolve(SERVER_SRC_DIR, 'modules/case-simulation/domain'),
    })
    expect(domainFiles.length).toBeGreaterThanOrEqual(15)
    for (const rel of domainFiles) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, 'modules/case-simulation/domain', rel), 'utf8')
      expect(source, `domain/${rel} must not import forbidden runtime/IO deps`).not.toMatch(
        /from\s+['"](?:hono|react|drizzle-orm|better-sqlite3|node:sqlite|node:fs|node:process|[^'"]*infrastructure\/sqlite)/,
      )
      expect(source, `domain/${rel} must not read process.env`).not.toMatch(/\bprocess\.env\b/)
    }

    // 3. Strict 24-table SQL ownership in infra/ ONLY (8 platform tables -> clinical-evidence, 3 prompt card tables -> cds)
    const ownedTables = getTablesByOwner('case-simulation')
    expect(ownedTables).toHaveLength(24)
    expect(ownedTables).toContain('coronary_handoff')
    expect(ownedTables).toEqual(expect.arrayContaining(['coronary_time_advance', 'coronary_visit_date']))
    expect(ownedTables).not.toContain('scenario_epoch_state')
    expect(ownedTables).not.toContain('clinical_fact_verification')
    expect(ownedTables).not.toContain('clinical_prompt_card_snapshot')
    const ownedSet = new Set<string>(ownedTables)

    const infraFiles = globSync('**/*.ts', {
      cwd: resolve(SERVER_SRC_DIR, 'modules/case-simulation/infra'),
    })
    expect(infraFiles.length).toBeGreaterThanOrEqual(5)
    const touchedInfraTables = new Set<string>()
    for (const rel of infraFiles) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, 'modules/case-simulation/infra', rel), 'utf8')
      for (const table of extractSqlTableIdentifiers(source)) {
        expect(ownedSet.has(table), `infra/${rel} references non-owned table "${table}"`).toBe(true)
        touchedInfraTables.add(table)
      }
    }
    expect(touchedInfraTables.size).toBeGreaterThanOrEqual(15)

    // Non-infra files inside modules/case-simulation MUST contain zero raw SQL prepare calls
    const nonInfraFiles = globSync('**/*.ts', {
      cwd: resolve(SERVER_SRC_DIR, 'modules/case-simulation'),
      exclude: ['infra/**'],
    })
    for (const rel of nonInfraFiles) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, 'modules/case-simulation', rel), 'utf8')
      expect(source, `${rel} must not execute raw SQL prepare() outside infra/`).not.toMatch(
        /\.driver\.prepare\(|\.prepare\(\s*[`'"]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/i,
      )
    }

    // 4. CANONICAL_MODULE_CATALOG reflects case-simulation implementedInModuleHost: true & matching requires
    const catalogEntry = CANONICAL_MODULE_CATALOG.find(item => item.id === 'case-simulation')
    const stubDef = createCaseSimulationModule({ caseSimulation: createStubCaseSimulationPort() })
    expect(catalogEntry).toMatchObject({
      id: 'case-simulation',
      layer: 3,
      tier: 'domain',
      implementedInModuleHost: true,
      dependsOn: [...stubDef.requires],
    })
    expect(stubDef.requires).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
    ])
    expect(stubDef.ownedTables).toEqual(ownedTables)

    // 5. app.ts contains ZERO /api/sim/v1/* routes AND ZERO synthetic-case HIS routes
    const appSource = readFileSync(resolve(SERVER_SRC_DIR, 'app.ts'), 'utf8')
    const appSimRoutes = [...appSource.matchAll(/app\.(?:get|post|put|delete|all)\(\s*['"](\/api\/sim\/v1\/[^'"]+)['"]/g)]
      .map(match => match[1]!)
    expect(appSimRoutes).toEqual([])
    expect(appSource).not.toContain('/api/his/v1/registration/synthetic-cases')
    expect(appSource).not.toContain('/api/his/v1/synthetic-cases/')

    // 6. runtime.ts has ZERO inline outbox handler branches and ZERO retired Synthea legacy
    const runtimeSource = readFileSync(resolve(SERVER_SRC_DIR, 'runtime.ts'), 'utf8')
    expect(runtimeSource).not.toContain('UnavailableScenarioGenerationProvider')
    expect(runtimeSource).not.toContain('dispatchScenarioGenerationJobs')
    expect(runtimeSource).not.toContain('generationCycle')
    expect(runtimeSource).not.toMatch(/if\s*\(\s*event\.kind\s*===/)
  }, 30_000)

  it('boots cleanly via ModuleHost with narrowed dependency enforcement and declarative OutboxHandlerRegistry registration', async () => {
    const calledResolvers: string[] = []
    const stubSim = createProxyStub<CaseSimulationPort>('CaseSimulationPort', {
      resolveLaboratoryRequest: async (_ws, _epoch, requestId) => {
        calledResolvers.push(`lab:${requestId}`)
        return undefined
      },
      resolveExaminationRequest: (_ws, _epoch, requestId) => {
        calledResolvers.push(`exam:${requestId}`)
        return {
          conclusion: '正常窦性心律',
          findings: '心率 72 次/分',
          observations: [],
        } as unknown as ReturnType<CaseSimulationPort['resolveExaminationRequest']>
      },
      resolveImagingRequest: async (_ws, _epoch, requestId) => {
        calledResolvers.push(`img:${requestId}`)
        return {} as Awaited<ReturnType<CaseSimulationPort['resolveImagingRequest']>>
      },
      resolvePathologyRequest: async (_ws, _epoch, requestId) => {
        calledResolvers.push(`path:${requestId}`)
        return {} as Awaited<ReturnType<CaseSimulationPort['resolvePathologyRequest']>>
      },
    })

    // Missing dependencies -> ModuleGraphError(MISSING_DEPENDENCY)
    await expect(ModuleHost.boot({
      modules: [createCaseSimulationModule({ caseSimulation: stubSim })],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'MISSING_DEPENDENCY',
    } satisfies Partial<ModuleGraphError>)

    // Standalone ModuleHost boot with ONLY narrowed hard dependencies (omitting L2 outpatient/inpatient/diagnostics/pharmacy/billing)
    const hospitalPackStub = createProxyStub<HospitalPackService>('HospitalPackService', {
      referenceProvider: createProxyStub<HospitalPackService['referenceProvider']>('ReferenceProvider'),
    })
    const hookDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    try {
      const host = await ModuleHost.boot({
        allowDomainSubset: true,
        inTransactionHooks: new InTransactionHookRegistry({ database: hookDb }),
        modules: [
          createIdentityModule({ identity: createProxyStub<IdentityPort>('IdentityPort') }),
          createHospitalCatalogModule({ hospitalPackService: hospitalPackStub }),
          createDataGovernanceModule({
            dataGovernance: createProxyStub<DataGovernancePort>('DataGovernancePort', {
              syncCatalog: () => ({
                registeredCount: 0,
                assets: [],
                records: [],
                missingRuntimeFiles: [],
              }),
              setActualPortProviders: () => undefined,
              setLaunchSignatureModeProvider: () => undefined,
              close: () => undefined,
            }),
          }),
          createClinicalEvidenceModule({
            clinicalEvidence: createProxyStub<ClinicalEvidencePort>('ClinicalEvidencePort', {
              externalEvidenceSource: createUnconnectedExternalEvidenceSourceProvider(),
              diseasePacks: { registry: { listEffective: () => [] } } as unknown as ClinicalEvidencePort['diseasePacks'],
              packDeclarations: createProxyStub<DiseasePackDeclarationReadPort>('DiseasePackDeclarationReadPort', {
                findTriggerCandidates: () => [],
                getDeclaration: () => undefined,
                listEnabledDeclarations: () => [],
              }),
              attachOutpatientSubjectResolver: () => undefined,
              attachInpatientSubjectResolver: () => undefined,
              attachExternalVisibleHistoryReader: () => undefined,
              attachExamScorer: () => undefined,
              setInpatientHost: () => undefined,
              attachBaselineProvider: () => undefined,
            }),
          }),
          createCaseSimulationModule({ caseSimulation: stubSim }),
        ],
      })

      expect(host.bootedModules).toEqual([
        'identity',
        'hospital-catalog',
        'data-governance',
        'clinical-evidence',
        'case-simulation',
      ])
      expect(host.ports.resolve(CASE_SIMULATION_PORT)).toBe(stubSim)

      // Injected simulation also registers DIAGNOSTIC_SIMULATION_RESOLVER_PORT delegating all 4 report resolvers
      const injectedResolver = host.ports.resolve(DIAGNOSTIC_SIMULATION_RESOLVER_PORT)
      expect(await injectedResolver.resolveLaboratoryRequest!({
        event: {
          attempt: 1,
          correlationId: 'corr-1',
          epoch: 'epoch-1',
          eventId: 'evt-1',
          payload: {},
          scenarioRunId: 'run-1',
          workspaceId: 'ws-1',
        },
        isCurrent: () => true,
        requestId: 'req-lab-1',
        signal: new AbortController().signal,
      })).toEqual({ kind: 'resolved' })
      expect(injectedResolver.resolveExaminationRequest!({
        attempt: 1,
        epoch: 'epoch-1',
        requestId: 'req-exam-1',
        workspaceId: 'ws-1',
      }).kind).toBe('resolved')
      expect((await injectedResolver.resolveImagingRequest!({
        attempt: 1,
        epoch: 'epoch-1',
        requestId: 'req-img-1',
        workspaceId: 'ws-1',
      })).kind).toBe('resolved')
      expect((await injectedResolver.resolvePathologyRequest!({
        attempt: 1,
        epoch: 'epoch-1',
        requestId: 'req-path-1',
        workspaceId: 'ws-1',
      })).kind).toBe('resolved')
      expect(calledResolvers).toEqual([
        'lab:req-lab-1',
        'exam:req-exam-1',
        'img:req-img-1',
        'path:req-path-1',
      ])

      // Minimal slice without diagnostics/pharmacy registers 0 outbox consumers for those disabled modules
      expect(host.outbox.listKinds()).toEqual([])

      const health = await host.healthCheck()
      expect(health.checks['case-simulation']).toEqual({
        ok: true,
        message: 'Case simulation module ready',
        details: {
          ownedTableCount: 24,
          outboxHandlerCount: 0,
        },
      })

      await host.shutdown()
    } finally {
      hookDb.close()
    }

    // Full runtime registers diagnostics (14) and pharmacy (1) outbox handlers under their own modules,
    // plus inpatient.drg.agent.analyze under inpatient; case-simulation registers 0 outbox handlers.
    const { runtime } = await createRuntime()
    expect(runtime.moduleHost.bootedModules).toContain('case-simulation')
    const runtimeHealth = await runtime.moduleHost.healthCheck()
    expect(runtimeHealth.ok).toBe(true)
    expect(runtimeHealth.checks['case-simulation']).toEqual({
      ok: true,
      message: 'Case simulation module ready',
      details: {
        ownedTableCount: 24,
        outboxHandlerCount: 0,
      },
    })
    for (const kind of DIAGNOSTICS_OUTBOX_HANDLER_KINDS) {
      expect(runtime.moduleHost.outbox.getOwner(kind)).toBe('diagnostics')
    }
    for (const kind of PHARMACY_OUTBOX_HANDLER_KINDS) {
      expect(runtime.moduleHost.outbox.getOwner(kind)).toBe('pharmacy')
    }
    expect(runtime.moduleHost.outbox.getOwner('inpatient.drg.agent.analyze')).toBe('inpatient')
  })

  it('compiles authored-synthetic, open-dataset (FHIR R4 & R5), and deidentified-real Case Sources via GoldenCaseCompiler with immutable externalHistory and hard Case Truth isolation', () => {
    const compiler = new GoldenCaseCompiler()

    // 1. authored-synthetic: PCI fixed case source + cardiorenal pack
    const pciSource = buildFixedPciCaseSource()
    const pciCompiled = compiler.compile({
      bundle: pciSource.raw,
      format: 'fhir-r4-bundle',
      origin: 'authored-synthetic',
      provenance: {
        origin: 'authored-synthetic',
        releaseVersion: '2026-11-13.r1',
        sourceId: 'pci-fixed-source',
      },
    })
    expect(pciCompiled.origin).toBe('authored-synthetic')
    expect(pciCompiled.externalHistory.readOnly).toBe(true)
    expect(pciCompiled.caseTruth.accessScope).toBe('administrator-only')
    expect(pciCompiled.caseTruth.hiddenResourceReferences.length).toBeGreaterThan(0)
    expect(compiledCardiorenalAuthoredCasePack.cases).toHaveLength(5)
    for (const authoredCase of compiledCardiorenalAuthoredCasePack.cases) {
      expect(authoredCase.goldenCase.origin).toBe('authored-synthetic')
      expect(authoredCase.goldenCase.caseTruth.accessScope).toBe('administrator-only')
      expect(authoredCase.goldenCase.externalHistory.readOnly).toBe(true)
    }

    // 2. open-dataset: FHIR R4 (`period.start`) and FHIR R5 (`actualPeriod.start`)
    const openR4Bundle = buildMinimalFhirBundle({
      format: 'fhir-r4-bundle',
      patientId: 'open-r4-001',
      priorDiagnosisCode: 'I10',
      priorDiagnosisDisplay: '原发性高血压',
      indexDiagnosisCode: 'J18.9',
      indexDiagnosisDisplay: '社区获得性肺炎',
    })
    const openR4 = compileGoldenCase({
      bundle: openR4Bundle,
      format: 'fhir-r4-bundle',
      origin: 'open-dataset',
      provenance: {
        origin: 'open-dataset',
        datasetId: 'mimic-iv-demo-fhir',
        releaseVersion: '2.1',
        sourceId: 'open-r4-001',
      },
    })
    expect(openR4.origin).toBe('open-dataset')
    expect(openR4.format).toBe('fhir-r4-bundle')
    expect(openR4.caseType).toBe('new-problem')
    expect(openR4.externalHistory.timeline.map(item => item.sourceReference)).toEqual([
      'urn:uuid:enc-prior-open-r4-001',
      'urn:uuid:cond-prior-open-r4-001',
      'urn:uuid:obs-prior-open-r4-001',
    ])
    expect(openR4.caseTruth.hiddenResourceReferences).toEqual([
      'urn:uuid:cond-index-open-r4-001',
      'urn:uuid:enc-index-open-r4-001',
      'urn:uuid:obs-index-open-r4-001',
    ])

    // Strict disjointness between externalHistory and caseTruth
    const visibleSet = new Set(openR4.externalHistory.visibleResourceReferences)
    for (const hiddenRef of openR4.caseTruth.hiddenResourceReferences) {
      expect(visibleSet.has(hiddenRef)).toBe(false)
    }

    // Read-only externalHistory immutability (frozen deep)
    expect(Object.isFrozen(openR4.externalHistory)).toBe(true)
    expect(Object.isFrozen(openR4.externalHistory.timeline)).toBe(true)
    expect(() => {
      ;(openR4.externalHistory.visibleResourceReferences as string[]).push('tampered')
    }).toThrow(TypeError)
    expect(() => {
      ;(openR4.externalHistory.visibleResources[0]!.resource as Record<string, unknown>).id = 'tampered'
    }).toThrow(TypeError)

    const openR5Bundle = buildMinimalFhirBundle({
      format: 'fhir-r5-bundle',
      patientId: 'open-r5-002',
      priorDiagnosisCode: 'E11.9',
      priorDiagnosisDisplay: '2型糖尿病',
      indexDiagnosisCode: 'I20.0',
      indexDiagnosisDisplay: '不稳定型心绞痛',
    })
    const openR5 = compileGoldenCase({
      bundle: openR5Bundle,
      format: 'fhir-r5-bundle',
      origin: 'open-dataset',
      provenance: {
        origin: 'open-dataset',
        datasetId: 'open-ehr-r5',
        sourceId: 'open-r5-002',
      },
    })
    expect(openR5.format).toBe('fhir-r5-bundle')
    expect(openR5.caseTruth.indexEncounterReference).toBe('urn:uuid:enc-index-open-r5-002')
    expect(openR5.externalHistory.timeline).toHaveLength(3)

    // 3. deidentified-real: MUST require deidentificationAttestationRef
    const realBundle = buildMinimalFhirBundle({
      format: 'fhir-r5-bundle',
      patientId: 'deid-real-003',
      priorDiagnosisCode: 'I10',
      priorDiagnosisDisplay: '原发性高血压',
      indexDiagnosisCode: 'I21.4',
      indexDiagnosisDisplay: '急性非ST段抬高型心肌梗死',
    })
    expect(() => compileGoldenCase({
      bundle: realBundle,
      format: 'fhir-r5-bundle',
      origin: 'deidentified-real',
      provenance: {
        origin: 'deidentified-real',
        sourceId: 'hospital-deid-003',
      },
    })).toThrow(GoldenCaseCompileError)
    try {
      compileGoldenCase({
        bundle: realBundle,
        format: 'fhir-r5-bundle',
        origin: 'deidentified-real',
        provenance: {
          origin: 'deidentified-real',
          sourceId: 'hospital-deid-003',
        },
      })
    } catch (error) {
      expect(error).toBeInstanceOf(GoldenCaseCompileError)
      expect((error as GoldenCaseCompileError).code).toBe('DEIDENTIFICATION_ATTESTATION_REQUIRED')
    }

    // Mismatched origin vs provenance.origin rejected
    try {
      compileGoldenCase({
        bundle: realBundle,
        format: 'fhir-r5-bundle',
        origin: 'open-dataset',
        provenance: {
          origin: 'deidentified-real',
          deidentificationAttestationRef: 'attest://zone2/deid-2026-001',
          sourceId: 'hospital-deid-003',
        },
      })
      expect.unreachable('Expected ORIGIN_PROVENANCE_MISMATCH')
    } catch (error) {
      expect(error).toBeInstanceOf(GoldenCaseCompileError)
      expect((error as GoldenCaseCompileError).code).toBe('ORIGIN_PROVENANCE_MISMATCH')
    }

    // Persona leaking hidden index diagnosis is rejected
    try {
      compileGoldenCase({
        bundle: realBundle,
        format: 'fhir-r5-bundle',
        origin: 'deidentified-real',
        persona: {
          chiefComplaint: '胸痛3小时，诊断急性非ST段抬高型心肌梗死',
          knownHistorySummary: '高血压5年',
          medicationMemory: '规律口服氨氯地平',
          openingStatement: '医生我得了急性非ST段抬高型心肌梗死',
          persona: {
            attitude: '紧张',
            character: '急切',
            healthLiteracy: '普通',
            speechStyle: '直接',
          },
          symptomExperience: '胸骨后压榨样疼痛伴出汗',
        },
        provenance: {
          origin: 'deidentified-real',
          deidentificationAttestationRef: 'attest://zone2/deid-2026-001',
          sourceId: 'hospital-deid-003',
        },
      })
      expect.unreachable('Expected PERSONA_LEAKS_HIDDEN_DIAGNOSIS')
    } catch (error) {
      expect(error).toBeInstanceOf(GoldenCaseCompileError)
      expect((error as GoldenCaseCompileError).code).toBe('PERSONA_LEAKS_HIDDEN_DIAGNOSIS')
    }

    // Valid deidentified-real with clean symptom-only persona succeeds
    const deidReal = compileGoldenCase({
      bundle: realBundle,
      format: 'fhir-r5-bundle',
      origin: 'deidentified-real',
      persona: {
        chiefComplaint: '胸骨后闷痛 3 小时',
        knownHistorySummary: '高血压病史 5 年',
        medicationMemory: '规律服用降压药',
        openingStatement: '医生，我胸口闷痛 3 个小时了，有点出汗。',
        persona: {
          attitude: '配合',
          character: '沉稳',
          healthLiteracy: '普通',
          speechStyle: '简明',
        },
        symptomExperience: '活动后加重，休息缓解不明显',
      },
      provenance: {
        origin: 'deidentified-real',
        deidentificationAttestationRef: 'attest://zone2/deid-2026-001',
        sourceId: 'hospital-deid-003',
      },
    })
    expect(deidReal.origin).toBe('deidentified-real')
    expect(deidReal.provenance.deidentificationAttestationRef).toBe('attest://zone2/deid-2026-001')

    // 4. compileGoldenCasePack compiles mixed-origin pack deterministically
    const pack1 = compileGoldenCasePack({
      packId: 'mixed-origin-pack',
      version: '1.0.0',
      cases: [
        {
          bundle: pciSource.raw,
          format: 'fhir-r4-bundle',
          origin: 'authored-synthetic',
          provenance: { origin: 'authored-synthetic', sourceId: 'pci-1' },
        },
        {
          bundle: openR4Bundle,
          format: 'fhir-r4-bundle',
          origin: 'open-dataset',
          provenance: { origin: 'open-dataset', datasetId: 'mimic-demo', sourceId: 'open-1' },
        },
        {
          bundle: realBundle,
          format: 'fhir-r5-bundle',
          origin: 'deidentified-real',
          provenance: {
            origin: 'deidentified-real',
            deidentificationAttestationRef: 'attest://zone2/deid-2026-001',
            sourceId: 'real-1',
          },
        },
      ],
    })
    const pack2 = compileGoldenCasePack({
      packId: 'mixed-origin-pack',
      version: '1.0.0',
      cases: [
        {
          bundle: pciSource.raw,
          format: 'fhir-r4-bundle',
          origin: 'authored-synthetic',
          provenance: { origin: 'authored-synthetic', sourceId: 'pci-1' },
        },
        {
          bundle: openR4Bundle,
          format: 'fhir-r4-bundle',
          origin: 'open-dataset',
          provenance: { origin: 'open-dataset', datasetId: 'mimic-demo', sourceId: 'open-1' },
        },
        {
          bundle: realBundle,
          format: 'fhir-r5-bundle',
          origin: 'deidentified-real',
          provenance: {
            origin: 'deidentified-real',
            deidentificationAttestationRef: 'attest://zone2/deid-2026-001',
            sourceId: 'real-1',
          },
        },
      ],
    })
    expect(pack1.cases).toHaveLength(3)
    expect(pack1.contentHash).toBe(pack2.contentHash)
    expect(Object.isFrozen(pack1)).toBe(true)
  })

  it('retires UnavailableScenarioGenerationProvider and runtime scenario_generation_job polling/requeue loop while preserving historical table schema', async () => {
    const setup = await createRuntime()
    const { runtime, options } = setup

    // Runtime no longer exposes dispatchScenarioGenerationJobs
    expect('dispatchScenarioGenerationJobs' in runtime).toBe(false)

    const adminCookie = await setup.login('admin')
    const adminContext = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor

    // Enqueueing legacy dynamic Synthea generation fails cleanly with 503 PROVIDER_NOT_AVAILABLE
    const retiredRequest = {
      moduleMode: 'all' as const,
      modules: [],
      name: 'retired-synthea-batch',
      population: { age: { minimum: 18, maximum: 80 }, count: 1, gender: 'any' as const },
      providerId: 'synthea' as const,
      seeds: { clinical: 42, population: 42 },
      timeRange: { start: '2020-01-01', end: '2026-08-01' },
      timeZone: 'Asia/Shanghai' as const,
    }
    await expect(runtime.scenarioData.enqueueGeneration({
      context: adminContext,
      idempotencyKey: randomUUID(),
      request: retiredRequest,
    })).rejects.toThrow(ScenarioDataError)
    try {
      await runtime.scenarioData.enqueueGeneration({
        context: adminContext,
        idempotencyKey: randomUUID(),
        request: retiredRequest,
      })
      expect.unreachable('Expected PROVIDER_NOT_AVAILABLE')
    } catch (error) {
      expect(error).toBeInstanceOf(ScenarioDataError)
      expect((error as ScenarioDataError).code).toBe('PROVIDER_NOT_AVAILABLE')
      expect((error as ScenarioDataError).status).toBe(503)
    }

    // processNextGenerationJob is a safe no-op returning undefined
    expect(await runtime.scenarioData.processNextGenerationJob()).toBeUndefined()

    // Historical `scenario_generation_job` table stays intact AND boot does NOT requeue historical rows
    const now = new Date().toISOString()
    runtime.database.driver.prepare(`
      INSERT INTO scenario_generation_job (
        workspace_id, job_id, request_json, status, actor_context_json,
        result_profile_ids_json, result_case_ids_json,
        created_by_actor_id, created_at, started_at, updated_at
      ) VALUES (?, ?, '{}', 'running', ?, '[]', '[]', 'actor-administrator', ?, ?, ?)
    `).run(
      'workspace-demo',
      'hist-gen-job-1',
      JSON.stringify(adminContext),
      now,
      now,
      now,
    )

    await runtime.close()
    const restarted = await createClinMeshRuntime(options)
    cleanups.push(async () => {
      await restarted.close()
    })

    const row = restarted.database.driver.prepare(`
      SELECT status FROM scenario_generation_job WHERE job_id = ?
    `).get('hist-gen-job-1') as { status: string } | undefined
    expect(row?.status).toBe('running')
  })

  it('executes /api/sim/v1/* routes, hard Case Truth isolation, synthetic-case visit starts, and outbox-driven Lab, Exam (ECG), and Coronary Angiography resolution', async () => {
    const setup = await createRuntime()
    const { runtime, login, mutate } = setup
    const admin = await login('admin')
    const registrar = await login('registrar')
    const triage = await login('triage')
    const doctor = await login('doctor')
    const wardNurse = await login('ward-nurse')
    const inpatientDoctor = await login('inpatient-doctor')

    // 1. Scenario current + advance-time + CSRF guard + reset
    const currentRes = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: admin },
    })
    expect(currentRes.status).toBe(200)
    const current = scenarioStateSchema.parse(await currentRes.json())
    expect(current.epoch).toBe('epoch-1')

    // Untrusted origin rejected by CSRF guard BEFORE parsing
    const expectedVirtualTime = current.virtualTime
    const targetVirtualTime = new Date(Date.parse(expectedVirtualTime) + 30 * 60_000).toISOString()
    const csrfBlocked = await mutate(
      admin,
      `/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`,
      { input: { expectedVirtualTime, targetVirtualTime } },
      'POST',
      randomUUID(),
      'https://untrusted.example.invalid',
    )
    expect(csrfBlocked.status).toBe(403)

    const advanced = await mutate(
      admin,
      `/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`,
      { input: { expectedVirtualTime, targetVirtualTime } },
    )
    expect(advanced.status, await advanced.clone().text()).toBe(200)

    const resetRes = await mutate(
      admin,
      `/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/reset`,
      { clearPatientLibrary: false },
    )
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)
    const resetState = scenarioStateSchema.parse((await resetRes.json() as { data: unknown }).data)
    expect(resetState.epoch).not.toBe('epoch-1')
    const activeEpoch = resetState.epoch

    // 2. Authored Case Pack read + prepare via /api/sim/v1/*
    const packBefore = authoredCasePackSummarySchema.parse(
      await (await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
        headers: { cookie: admin },
      })).json(),
    )
    expect(packBefore.cases).toHaveLength(5)
    expect(packBefore.readyCount).toBe(0)

    const packPrepareRes = await mutate(admin, '/api/sim/v1/synthetic-cases/authored-pack/prepare', {
      input: { expectedEpoch: activeEpoch },
    })
    expect(packPrepareRes.status, await packPrepareRes.clone().text()).toBe(200)
    const preparedPack = authoredCasePackPrepareResponseSchema.parse(await packPrepareRes.json())
    expect(preparedPack.data.readyCount).toBe(5)

    // PCI prepare via /api/sim/v1/*
    const pciPrepareRes = await mutate(admin, '/api/sim/v1/synthetic-cases/pci/prepare', {
      input: { expectedEpoch: activeEpoch },
    })
    expect(pciPrepareRes.status, await pciPrepareRes.clone().text()).toBe(200)
    const preparedPci = pciCaseSourceResponseSchema.parse(await pciPrepareRes.json())
    expect(preparedPci.data.case.status).toBe('brief-ready')

    // Synthetic patients listing & persona revisions via /api/sim/v1/*
    const patientList = syntheticPatientProfileListSchema.parse(
      await (await runtime.app.request('/api/sim/v1/synthetic-patients', {
        headers: { cookie: admin },
      })).json(),
    )
    expect(patientList.total).toBe(6)

    const case1 = preparedPack.data.cases[0]!.case!
    const personaList = patientPersonaRevisionListSchema.parse(
      await (await runtime.app.request(
        `/api/sim/v1/synthetic-cases/${case1.caseId}/patient-persona-revisions`,
        { headers: { cookie: admin } },
      )).json(),
    )
    expect(personaList.activeRevision).toBe(1)

    // 3. Hard Case Truth admin-only isolation over HTTP
    const nonAdminTruth = await runtime.app.request(
      `/api/sim/v1/admin/synthetic-cases/${case1.caseId}/truth`,
      { headers: { cookie: doctor } },
    )
    expect(nonAdminTruth.status).toBe(403)
    expect(nonAdminTruth.headers.get('cache-control')).toBe('no-store')

    const adminTruthRes = await runtime.app.request(
      `/api/sim/v1/admin/synthetic-cases/${case1.caseId}/truth`,
      { headers: { cookie: admin } },
    )
    expect(adminTruthRes.status).toBe(200)
    expect(adminTruthRes.headers.get('cache-control')).toBe('no-store')
    const adminTruth = administratorCaseTruthSchema.parse(await adminTruthRes.json())
    expect(adminTruth.items.length).toBeGreaterThan(0)

    // 4. Synthetic-case outpatient visit start + outbox-driven ECG examination resolution
    const readyListRes = await runtime.app.request('/api/his/v1/registration/synthetic-cases', {
      headers: { cookie: registrar },
    })
    expect(readyListRes.status).toBe(200)
    const readyText = await readyListRes.text()
    expect(readyText).toContain(case1.caseId)
    expect(readyText).not.toMatch(/hiddenResources|caseTruth|I21\.4/)

    const regCatalog = registrationCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/registration', {
        headers: { cookie: registrar },
      })).json(),
    )
    const startOpRes = await mutate(
      registrar,
      `/api/his/v1/synthetic-cases/${case1.caseId}/actions/start-outpatient-visit`,
      {
        activeBriefRevision: case1.activeBriefRevision!,
        departmentId: regCatalog.departments[0]!.id,
        expectedCaseRevision: case1.revision,
        locationId: regCatalog.locations[0]!.id,
        visitDate: regCatalog.virtualDate,
        visitTypeId: regCatalog.visitTypes[0]!.id,
      },
    )
    expect(startOpRes.status, await startOpRes.clone().text()).toBe(200)
    const startedOp = startSyntheticCaseResultSchema.parse((await startOpRes.json()).data)
    expect(startedOp.syntheticCaseId).toBe(case1.caseId)

    // Zero Case Truth leak in FHIR Condition before doctor diagnoses
    const fhirCondBefore = fhirBundleSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Condition?patient=Patient/${startedOp.patientId}`, {
        headers: { cookie: doctor },
      })).json(),
    )
    expect(fhirCondBefore.entry ?? []).toHaveLength(0)

    // Triage -> Start first visit -> Satisfy order prerequisites -> Issue ECG examination -> Pay -> Dispatch outbox
    const triageRes = await mutate(
      triage,
      `/api/his/v1/encounters/${startedOp.encounterId}/actions/record-triage`,
      {
        expectedVersions: {
          [`Encounter/${startedOp.encounterId}`]: '1',
          [`Task/${startedOp.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 82, systolicMmHg: 138 },
          chiefComplaint: '间断胸骨后闷痛 6 小时',
          oxygenSaturationPct: 98,
          pulseBpm: 84,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      },
    )
    expect(triageRes.status, await triageRes.clone().text()).toBe(200)
    const triaged = triageResponseSchema.parse(await triageRes.json()).data

    const firstVisitRes = await mutate(
      doctor,
      `/api/his/v1/encounters/${startedOp.encounterId}/actions/start-first-visit`,
      {
        expectedVersions: {
          [`Encounter/${startedOp.encounterId}`]: '2',
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        input: {},
      },
    )
    expect(firstVisitRes.status, await firstVisitRes.clone().text()).toBe(200)
    startVisitResponseSchema.parse(await firstVisitRes.json())

    await satisfyOutpatientOrderPrerequisites(runtime, doctor, startedOp.outpatientCaseId, {
      diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease',
    })
    const detail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${startedOp.outpatientCaseId}`, {
        headers: { cookie: doctor },
      })).json(),
    )
    const examDraftRes = await mutate(
      doctor,
      `/api/his/v1/encounters/${startedOp.encounterId}/examination-request/draft`,
      {
        expectedVersions: { [`Encounter/${startedOp.encounterId}`]: detail.encounter.versionId },
        input: {
          expectedDraftVersion: detail.examinationRequests?.draftVersion ?? 0,
          indication: '胸痛排查心肌缺血',
          serviceId: 'examination-ecg-12-lead',
        },
      },
      'PUT',
    )
    expect(examDraftRes.status, await examDraftRes.clone().text()).toBe(200)
    const examDraftVersion = (await examDraftRes.json()).data.draftVersion as number
    const examIssueRes = await mutate(
      doctor,
      `/api/his/v1/encounters/${startedOp.encounterId}/examination-request/actions/issue`,
      {
        expectedVersions: { [`Encounter/${startedOp.encounterId}`]: detail.encounter.versionId },
        input: { expectedDraftVersion: examDraftVersion },
      },
    )
    expect(examIssueRes.status, await examIssueRes.clone().text()).toBe(200)
    const issuedExam = examinationRequestSchema.parse((await examIssueRes.json()).data.request)

    await payOutpatientInvestigation(runtime, {
      caseId: startedOp.outpatientCaseId,
      category: 'examination',
      chargeItemId: issuedExam.billing!.chargeItemId,
    })

    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* drain outbox */ }

    const detailAfterExam = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${startedOp.outpatientCaseId}`, {
        headers: { cookie: doctor },
      })).json(),
    )
    const reportedExam = detailAfterExam.examinationRequests!.requests.find(item => item.id === issuedExam.id)!
    expect(reportedExam.status).toBe('reported')
    expect(reportedExam.report!.impression).toContain('ST段压低')

    // 5. PCI synthetic case -> start-inpatient-visit -> Inpatient Lab + Coronary Angiography via ModuleHost outbox
    const pciCase = preparedPci.data.case
    const startIpRes = await mutate(
      registrar,
      `/api/his/v1/synthetic-cases/${pciCase.caseId}/actions/start-inpatient-visit`,
      {
        activeBriefRevision: pciCase.activeBriefRevision!,
        expectedCaseRevision: pciCase.revision,
        expectedEpoch: activeEpoch,
        wardId: 'ward-general',
      },
    )
    expect(startIpRes.status, await startIpRes.clone().text()).toBe(200)
    const startedIp = startSyntheticInpatientCaseResponseSchema.parse(await startIpRes.json()).data
    expect(startedIp.admissionId).toBeTruthy()

    const admissions = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: wardNurse },
      })).json(),
    )
    const pciAdmission = admissions.items.find(item => item.id === startedIp.admissionId)!
    const recvRes = await mutate(
      wardNurse,
      `/api/his/v1/inpatient/admissions/${startedIp.admissionId}/receive`,
      { input: { bedId: 'bed-general-1', encounterVersion: pciAdmission.versionId } },
    )
    expect(recvRes.status, await recvRes.clone().text()).toBe(200)
    const admitted = inpatientCommandResponseSchema.parse(await recvRes.json()).data.admission

    // Prepare PCI hospital services & issue inpatient lab (WBC 6690-2) -> outbox resolution
    const pciData = inpatientPciDataResponseSchema.parse(
      await (await mutate(admin, '/api/his/v1/inpatient/pci-data/prepare', {
        input: { expectedEpoch: activeEpoch },
      })).json(),
    ).data
    const wbcService = pciData.package.laboratories.find(item => item.referenceConcept.code === '6690-2')!
    const admPath = `/api/his/v1/inpatient/admissions/${admitted.id}`
    const labIssueRes = await mutate(inpatientDoctor, `${admPath}/investigations/issue`, {
      input: {
        catalogVersion: wbcService.version,
        encounterVersion: admitted.versionId,
        selection: { kind: 'laboratory', catalogItemId: wbcService.id, indicationCode: 'clinical-assessment' },
      },
    })
    expect(labIssueRes.status, await labIssueRes.clone().text()).toBe(200)
    const labReq = inpatientInvestigationsSchema.parse((await labIssueRes.json()).data).laboratoryRequests[0]!
    const labSendRes = await mutate(wardNurse, `${admPath}/investigations/send`, {
      input: {
        expectedRequestVersion: labReq.version,
        requestId: labReq.id,
        serviceRequestVersion: labReq.serviceRequestVersion,
        taskVersion: labReq.taskVersion,
      },
    })
    expect(labSendRes.status, await labSendRes.clone().text()).toBe(200)

    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* drain lab outbox */ }

    const labAfter = inpatientInvestigationsSchema.parse(
      await (await runtime.app.request(`${admPath}/investigations`, {
        headers: { cookie: inpatientDoctor },
      })).json(),
    ).laboratoryRequests[0]!
    expect(labAfter.status).toBe('reported')
    expect(labAfter.report!.results[0]).toMatchObject({ code: '6690-2', value: 6.2 })

    // Inpatient coronary angiography -> outbox resolution via `inpatient.angiography.report`
    const surgCatalog = inpatientSurgeryCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/surgery-catalog', {
        headers: { cookie: inpatientDoctor },
      })).json(),
    )
    const angioProc = surgCatalog.procedures.find(item => item.coding.code === '88.5500')!
    const latestAdm = inpatientDetailSchema.parse(
      await (await runtime.app.request(admPath, { headers: { cookie: inpatientDoctor } })).json(),
    ).admission
    const angioReqRes = await mutate(inpatientDoctor, `${admPath}/surgeries/request`, {
      input: {
        anesthesiaMethod: 'local-infiltration',
        catalogVersion: angioProc.version,
        encounterVersion: latestAdm.versionId,
        locationId: 'location-catheterization-lab',
        plannedFor: '2026-08-24T11:00:00+08:00',
        preopOrderPolicy: 'continue-active',
        procedureId: angioProc.id,
        reason: '冠脉造影明确病变',
        surgeonPractitionerId: 'practitioner-inpatient-doctor',
        surgeryType: 'elective',
      },
    })
    expect(angioReqRes.status, await angioReqRes.clone().text()).toBe(200)
    const angioReq = inpatientSurgeryResponseSchema.parse(await angioReqRes.json()).data.requests
      .find(item => item.plannedProcedure.id === angioProc.id)!

    const preopRes = await mutate(wardNurse, `${admPath}/surgeries/check-preop`, {
      input: { expectedRequestVersion: angioReq.version, note: '术前核查通过', requestId: angioReq.id },
    })
    expect(preopRes.status, await preopRes.clone().text()).toBe(200)
    const afterPreop = inpatientSurgeryResponseSchema.parse(await preopRes.json()).data.requests
      .find(item => item.id === angioReq.id)!

    const clinicalState = inpatientFullClinicalSchema.parse(
      await (await runtime.app.request(`${admPath}/clinical`, {
        headers: { cookie: inpatientDoctor },
      })).json(),
    )
    const consentRes = await mutate(inpatientDoctor, `${admPath}/surgeries/confirm-consent`, {
      input: {
        expectedDiagnosisRevision: clinicalState.diagnosis.revision,
        expectedRequestVersion: afterPreop.version,
        note: '患者签署知情同意',
        patientChoice: 'agree',
        requestId: angioReq.id,
        signerName: latestAdm.patientName,
        signerRole: 'patient',
      },
    })
    expect(consentRes.status, await consentRes.clone().text()).toBe(200)
    const afterConsent = inpatientSurgeryResponseSchema.parse(await consentRes.json()).data.requests
      .find(item => item.id === angioReq.id)!

    const execRes = await mutate(inpatientDoctor, `${admPath}/surgeries/execute`, {
      input: {
        catalogVersion: angioProc.version,
        expectedRequestVersion: afterConsent.version,
        materials: [],
        note: '完成选择性冠脉造影',
        procedureId: angioProc.id,
        requestId: angioReq.id,
      },
    })
    expect(execRes.status, await execRes.clone().text()).toBe(200)

    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* drain angiography outbox */ }

    const angioReports = inpatientAngiographyReportsSchema.parse(
      await (await runtime.app.request(`${admPath}/angiography-reports`, {
        headers: { cookie: inpatientDoctor },
      })).json(),
    )
    expect(angioReports.reports.length).toBeGreaterThanOrEqual(1)
    expect(angioReports.reports[0]!.status).toBe('final')
    expect(angioReports.reports[0]!.measurements).toHaveLength(3)
  }, 60_000)

  it('resolves Imaging and Pathology requests end-to-end through declaratively registered ModuleHost outbox handlers', async () => {
    // 1. Imaging outbox resolution (imaging.accept-request -> start-request -> report-request)
    const imagingCreated = await createImagingRuntime(
      [caseBundle({ birthDate: '1962-04-12', gender: 'male', index: [{ ...lungCancer, resourceType: 'Condition' }], name: '合成影像验证患者' })],
      { persona: true },
    )
    cleanups.push(async () => {
      await imagingCreated.runtime.close()
      await rm(imagingCreated.directory, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
    })
    await installSyntheticImagingAssets({
      assetDirectory: imagingCreated.assetDirectory,
      assets: [{ assetId: 'm4a-mass-ct', examCode: 'chest-ct-plain' }],
      catalogDirectory: imagingCreated.catalogDirectory,
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [40, 79],
          assets: { 'chest-ct-plain': 'm4a-mass-ct' },
          conditionCodes: [lungCancer.code],
          finding: 'positive',
          id: 'lung-mass-male',
          label: '肺部肿块',
          sex: 'male',
        }],
        ruleVersion: 1,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })

    const imgAdmin = await fixtureSignIn(imagingCreated.runtime)
    const imgCaseId = await generateCase(imagingCreated.runtime, imgAdmin)
    await prepareImaging(imagingCreated.runtime, imgAdmin, [imgCaseId])
    const imgVisit = await startConsultation(imagingCreated.runtime, imgAdmin, imgCaseId)
    await satisfyOutpatientOrderPrerequisites(imagingCreated.runtime, imgVisit.doctor, imgVisit.outpatientCaseId)

    const imgDetail = doctorCaseDetailSchema.parse(
      await (await imagingCreated.runtime.app.request(`/api/his/v1/doctor/cases/${imgVisit.outpatientCaseId}`, {
        headers: { cookie: imgVisit.doctor },
      })).json(),
    )
    const imgDraftRes = await imagingCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/draft`,
      fixtureMutation(
        imgVisit.doctor,
        {
          expectedVersions: { [`Encounter/${imgVisit.encounterId}`]: imgDetail.encounter.versionId },
          input: {
            expectedDraftVersion: imgDetail.imagingRequests?.draftVersion ?? 0,
            indication: '持续咳嗽排查肺部占位',
            serviceId: 'imaging-chest-ct-plain',
          },
        },
        'PUT',
      ),
    )
    expect(imgDraftRes.status, await imgDraftRes.clone().text()).toBe(200)
    const imgDraft = imagingRequestDraftResponseSchema.parse(await imgDraftRes.json()).data
    const imgIssueRes = await imagingCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/actions/issue`,
      fixtureMutation(imgVisit.doctor, {
        expectedVersions: { [`Encounter/${imgVisit.encounterId}`]: imgDetail.encounter.versionId },
        input: { expectedDraftVersion: imgDraft.draftVersion },
      }),
    )
    expect(imgIssueRes.status, await imgIssueRes.clone().text()).toBe(200)
    const imgIssued = issueImagingRequestResponseSchema.parse(await imgIssueRes.json()).data.request
    await payOutpatientInvestigation(imagingCreated.runtime, {
      caseId: imgVisit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: imgIssued.billing!.chargeItemId,
    })

    while (await imagingCreated.runtime.dispatcher.dispatchOnce() !== undefined) { /* drain imaging outbox */ }

    const imgAfter = doctorCaseDetailSchema.parse(
      await (await imagingCreated.runtime.app.request(`/api/his/v1/doctor/cases/${imgVisit.outpatientCaseId}`, {
        headers: { cookie: imgVisit.doctor },
      })).json(),
    )
    const imgReported = imgAfter.imagingRequests!.requests.find(item => item.id === imgIssued.id)!
    expect(imgReported.status).toBe('reported')
    expect(imgReported.report?.studyId).toBeDefined()

    // 2. Pathology outbox resolution (pathology.accept-request -> start-request -> report-request)
    const pathCreated = await createImagingRuntime(
      [breastCaseBundle({ er: receptorPositive, name: '合成病理验证患者' })],
      { persona: true },
    )
    cleanups.push(async () => {
      await pathCreated.runtime.close()
      await rm(pathCreated.directory, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
    })
    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: 'synthetic-slide-luminal' }],
    })

    const pathAdmin = await fixtureSignIn(pathCreated.runtime)
    const pathCaseId = await generateCase(pathCreated.runtime, pathAdmin)
    await preparePathology(pathCreated.runtime, pathAdmin, [pathCaseId])
    const pathVisit = await startConsultation(pathCreated.runtime, pathAdmin, pathCaseId)
    await satisfyOutpatientOrderPrerequisites(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId)

    const pathDetail = doctorCaseDetailSchema.parse(
      await (await pathCreated.runtime.app.request(`/api/his/v1/doctor/cases/${pathVisit.outpatientCaseId}`, {
        headers: { cookie: pathVisit.doctor },
      })).json(),
    )
    const pathDraftRes = await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/draft`,
      fixtureMutation(
        pathVisit.doctor,
        {
          expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathDetail.encounter.versionId },
          input: {
            expectedDraftVersion: pathDetail.pathologyRequests?.draftVersion ?? 0,
            purpose: '外院乳腺肿物切除标本病理会诊，明确病理类型',
            serviceId: 'pathology-breast-slide-consultation',
            sourceProcedureReference: 'urn:uuid:procedure-0',
          },
        },
        'PUT',
      ),
    )
    expect(pathDraftRes.status, await pathDraftRes.clone().text()).toBe(200)
    const pathDraft = pathologyRequestDraftResponseSchema.parse(await pathDraftRes.json()).data
    const pathIssueRes = await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/actions/issue`,
      fixtureMutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathDetail.encounter.versionId },
        input: { expectedDraftVersion: pathDraft.draftVersion },
      }),
    )
    expect(pathIssueRes.status, await pathIssueRes.clone().text()).toBe(200)
    const pathIssued = issuePathologyRequestResponseSchema.parse(await pathIssueRes.json()).data.request
    await payOutpatientInvestigation(pathCreated.runtime, {
      caseId: pathVisit.outpatientCaseId,
      category: 'pathology',
      chargeItemId: pathIssued.billing!.chargeItemId,
    })

    while (await pathCreated.runtime.dispatcher.dispatchOnce() !== undefined) { /* drain pathology outbox */ }

    const pathAfter = doctorCaseDetailSchema.parse(
      await (await pathCreated.runtime.app.request(`/api/his/v1/doctor/cases/${pathVisit.outpatientCaseId}`, {
        headers: { cookie: pathVisit.doctor },
      })).json(),
    )
    const pathReported = pathAfter.pathologyRequests!.requests.find(item => item.id === pathIssued.id)!
    expect(pathReported.status).toBe('reported')
    expect(pathReported.report?.studyId).toBeDefined()
  }, 60_000)

  it('returns the stored receipt on idempotent start-outpatient-visit replay (even after case retirement)', async () => {
    const { runtime, login, mutate } = await createRuntime()
    const admin = await login('admin')
    const registrar = await login('registrar')

    const current = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
        headers: { cookie: admin },
      })).json(),
    )
    const packPrepareRes = await mutate(admin, '/api/sim/v1/synthetic-cases/authored-pack/prepare', {
      input: { expectedEpoch: current.epoch },
    })
    expect(packPrepareRes.status, await packPrepareRes.clone().text()).toBe(200)
    const preparedPack = authoredCasePackPrepareResponseSchema.parse(await packPrepareRes.json())
    const targetCase = preparedPack.data.cases[0]!.case!

    const regCatalog = registrationCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/registration', {
        headers: { cookie: registrar },
      })).json(),
    )
    const idempotencyKey = randomUUID()
    const startPayload = {
      activeBriefRevision: targetCase.activeBriefRevision!,
      departmentId: regCatalog.departments[0]!.id,
      expectedCaseRevision: targetCase.revision,
      locationId: regCatalog.locations[0]!.id,
      visitDate: regCatalog.virtualDate,
      visitTypeId: regCatalog.visitTypes[0]!.id,
    }
    const startPath = `/api/his/v1/synthetic-cases/${targetCase.caseId}/actions/start-outpatient-visit`

    const firstRes = await mutate(registrar, startPath, startPayload, 'POST', idempotencyKey)
    expect(firstRes.status, await firstRes.clone().text()).toBe(200)
    const firstBody = await firstRes.json()
    expect(startSyntheticCaseResultSchema.parse(firstBody.data).syntheticCaseId).toBe(targetCase.caseId)

    // Replay with the exact same Idempotency-Key must return the stored receipt
    const secondRes = await mutate(registrar, startPath, startPayload, 'POST', idempotencyKey)
    expect(secondRes.status, await secondRes.clone().text()).toBe(200)
    expect(await secondRes.json()).toEqual(firstBody)

    // Even after retiring/deleting the synthetic case row, idempotent replay must still return the stored receipt
    runtime.database.driver.prepare(`
      UPDATE synthetic_case_instance SET status = 'retired', revision = revision + 1
      WHERE workspace_id = 'workspace-demo' AND case_id = ?
    `).run(targetCase.caseId)
    const thirdRes = await mutate(registrar, startPath, startPayload, 'POST', idempotencyKey)
    expect(thirdRes.status, await thirdRes.clone().text()).toBe(200)
    expect(await thirdRes.json()).toEqual(firstBody)
  })

  it('authenticates the actor BEFORE JSON body parsing on mutating case-simulation routes (malformed JSON + invalid bearer returns 401)', async () => {
    const { runtime } = await createRuntime()
    const routes: Array<{ method: 'POST' | 'PUT'; path: string }> = [
      { method: 'POST', path: '/api/sim/v1/synthetic-cases/pci/prepare' },
      { method: 'POST', path: '/api/sim/v1/synthetic-cases/authored-pack/prepare' },
      { method: 'POST', path: '/api/sim/v1/admin/imaging-preparations' },
      { method: 'POST', path: '/api/sim/v1/admin/pathology-preparations' },
      { method: 'POST', path: '/api/sim/v1/synthetic-cases/nonexistent-case/patient-persona-revisions' },
      { method: 'PUT', path: '/api/sim/v1/synthetic-cases/nonexistent-case/patient-persona-revisions/active' },
      { method: 'POST', path: '/api/his/v1/synthetic-cases/nonexistent-case/actions/start-outpatient-visit' },
      { method: 'POST', path: '/api/his/v1/synthetic-cases/nonexistent-case/actions/start-inpatient-visit' },
    ]

    for (const route of routes) {
      const response = await runtime.app.request(route.path, {
        method: route.method,
        headers: {
          authorization: 'Bearer invalid',
          'content-type': 'application/json',
          origin: 'http://localhost',
          'idempotency-key': `unauth-malformed-${randomUUID()}`,
        },
        body: '{malformed-json',
      })
      expect(response.status, `${route.method} ${route.path} should return 401 before JSON parse`).toBe(401)
    }
  })
})
