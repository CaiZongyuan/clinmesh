import { createHash, randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billingCaseSchema,
  createPatientResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientDischargeResponseSchema,
  inpatientPaymentsSchema,
  inpatientSettlementPreviewSchema,
  inpatientSettlementResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { inpatientMaterialEstimatesSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientRecordSchema } from '@clinmesh/contracts/inpatient-record'
import { insuranceStateSchema } from '@clinmesh/contracts/insurance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentSessionService,
  ModelUsageService,
} from '../src/modules/agent-runtime/index.ts'
import {
  CommandExecutor,
  FatalModuleConfigurationError,
  FhirRepository,
  ModuleGraphError,
  ModuleHost,
  OptionalModuleLoader,
  OutboxHandlerRegistry,
  PortRegistry,
  SqliteUnitOfWork,
  WorkspaceRepository,
  applyMigrations,
  getTableOwnership,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  BILLING_PORT,
  BillingRepository,
  BillingService,
  InsuranceService,
  OutpatientInvestigationBilling,
  OutpatientRefunds,
  PaymentCollection,
  PaymentLedger,
  RefundLedger,
  createBillingModule,
  type DrgMaterialEstimateReadPort,
} from '../src/modules/billing/index.ts'
import {
  DRG_CN_PORT,
  DrgCnService,
  createDrgCnModule,
  type DrgCnPort,
  type DrgInpatientContextPort,
} from '../src/modules/drg-cn/index.ts'
import {
  HospitalPackService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import {
  IdentityService,
  createIdentityModule,
} from '../src/modules/identity/index.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { prepareDrgRulesPackage } from '../src/infrastructure/reference-data/drg-rules-prepare.ts'
import { syntheticDrgIdentity, syntheticDrgSource } from './fixtures/drg-synthetic-program.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import {
  syntheticNhcMedicalServiceSnapshot,
  syntheticWstValueSetSnapshot,
} from '../src/modules/hospital-catalog/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
  createDrgRuntimeContextAdapter,
} from './fixtures/billing-test-adapters.ts'
import {
  StubSyntheaProvider,
  persona,
  startConsultationCase,
  useSyntheticLaboratoryCatalog,
} from './fixtures/consultation.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function createStubDrgCnPort(): {
  port: DrgCnPort
  readPort: DrgMaterialEstimateReadPort
  closedCount: () => number
} {
  let closed = 0
  const readPort: DrgMaterialEstimateReadPort = {
    simulate: () => null,
    paymentReference: () => null,
    readAnalyses: () => [],
    enqueueEstimate: () => undefined,
    readPrePlansForRequestFacts: () => [],
  }
  const unsupported = () => {
    throw new Error('Stub DrgCnPort method not implemented for standalone boot test')
  }
  const port: DrgCnPort = {
    rules: null,
    materialEstimateReadPort: readPort,
    readPregroup: unsupported,
    pregroup: unsupported,
    readSimulation: unsupported,
    simulate: unsupported,
    assertOrderReview: unsupported,
    freezeForArchive: () => null,
    paymentReference: () => null,
    readPayerReviewPreview: unsupported,
    payerReview: unsupported,
    readPayerReviews: unsupported,
    readFollowup: unsupported,
    readFollowupState: unsupported,
    startFollowup: unsupported,
    stopFollowup: unsupported,
    currentFollowup: unsupported,
    listActiveFollowupTaskIds: () => [],
    processFollowupEvent: unsupported,
    readReview: unsupported,
    readRecordChecks: unsupported,
    actReviewTodo: unsupported,
    handoffReview: unsupported,
    readExplanation: unsupported,
    requestExplanation: unsupported,
    processExplanationEvent: unsupported,
    readAgent: unsupported,
    confirmAgentPlan: unsupported,
    listAgentPlans: () => [],
    listAgentAnalyses: () => [],
    findAuxiliaryAnalysis: () => undefined,
    listAuxiliaryAnalysesByKind: () => [],
    findLatestSurgeryRequestReasonTaskId: () => undefined,
    ownsAuxiliaryAnalysisTask: () => false,
    hasIntraoperativeReviewForMaterialUse: () => false,
    insertAuxiliaryAnalysis: unsupported,
    updateAuxiliaryAnalysis: unsupported,
    processAgentEvent: unsupported,
    refreshPending: () => undefined,
    refreshPendingReviews: () => undefined,
    close: () => {
      closed += 1
    },
  }
  return { port, readPort, closedCount: () => closed }
}

describe('M3.2 L2 Billing (modules/billing) + Optional CHS-DRG 3.0 (modules/drg-cn)', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const temporaryDirectories: string[] = []
  const closeCallbacks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      await closeCallbacks.pop()!()
    }
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (temporaryDirectories.length > 0) {
      await rm(temporaryDirectories.pop()!, { recursive: true, force: true })
    }
  })

  it('enforces pure domain/, zero billing->drg-cn imports, same-layer ports-only L2->L2, lazy drg-cn loading, and strict table ownership', () => {
    const billingDir = resolve(SERVER_SRC_DIR, 'modules/billing')
    const drgDir = resolve(SERVER_SRC_DIR, 'modules/drg-cn')
    const billingFiles = globSync('**/*.ts', { cwd: billingDir }).map(rel => rel.replaceAll('\\', '/')).toSorted()
    const drgFiles = globSync('**/*.ts', { cwd: drgDir }).map(rel => rel.replaceAll('\\', '/')).toSorted()

    expect(billingFiles).toEqual(expect.arrayContaining([
      'application/billing-service.ts',
      'application/inpatient-billing.ts',
      'application/inpatient-costs.ts',
      'application/inpatient-financial-adjustments.ts',
      'application/inpatient-insurance-adjustments.ts',
      'application/inpatient-insurance-source.ts',
      'application/inpatient-material-cost-projection.ts',
      'application/inpatient-material-estimate-basis.ts',
      'application/inpatient-material-estimate.ts',
      'application/inpatient-material-plans.ts',
      'application/inpatient-material-reservations.ts',
      'application/inpatient-payments.ts',
      'application/insurance-service.ts',
      'application/outpatient-insurance.ts',
      'application/outpatient-investigation-billing.ts',
      'application/outpatient-refunds.ts',
      'application/payment-channel.ts',
      'application/payment-collection.ts',
      'application/payment-ledger.ts',
      'application/refund-ledger.ts',
      'domain/catalog-insurance-coverage.ts',
      'domain/inpatient-cost-helpers.ts',
      'domain/investigation-pricing.ts',
      'domain/payment-channel-plan.ts',
      'http/routes.ts',
      'index.ts',
      'infra/billing-repository.ts',
      'infra/inpatient-billing-repository.ts',
      'module.ts',
      'ports.ts',
    ]))

    expect(drgFiles).toEqual(expect.arrayContaining([
      'application/drg-cn-service.ts',
      'application/inpatient-drg-agent.ts',
      'application/inpatient-drg-explanation.ts',
      'application/inpatient-drg-followup.ts',
      'application/inpatient-drg-review.ts',
      'application/inpatient-drg.ts',
      'domain/drg-grouping.ts',
      'domain/drg-helpers.ts',
      'domain/drg-program.ts',
      'http/routes.ts',
      'index.ts',
      'infra/drg-repository.ts',
      'module.ts',
      'ports.ts',
    ]))

    // 1. Billing module: pure domain/, zero drg-cn imports, zero legacy application/ imports, zero inpatient_drg_* SQL
    for (const rel of billingFiles) {
      const source = readFileSync(resolve(billingDir, rel), 'utf8')
      expect(source, `modules/billing/${rel} must never import drg-cn`).not.toMatch(/modules\/drg-cn|\.\.\/drg-cn/)
      expect(source, `modules/billing/${rel} must never import legacy src/application/`).not.toMatch(/\.\.\/\.\.\/application\//)
      expect(source, `modules/billing/${rel} must never touch inpatient_drg_* tables in SQL`).not.toMatch(/\binpatient_drg_[a-z_]+\b/)
      if (rel.startsWith('domain/')) {
        expect(source, `modules/billing/${rel} must be pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `modules/billing/${rel} must not read process.env`).not.toMatch(/\bprocess\.env\b/)
      }
      if (!rel.startsWith('infra/')) {
        expect(source, `SQL only allowed in infra/: modules/billing/${rel}`).not.toMatch(/\.driver\.prepare\s*\(/)
      }
    }

    // 2. DRG-CN module: pure domain/, same-layer billing imports ONLY via ports.ts, zero legacy application/ imports
    for (const rel of drgFiles) {
      const source = readFileSync(resolve(drgDir, rel), 'utf8')
      expect(source, `modules/drg-cn/${rel} must never import billing internals or index.ts`).not.toMatch(
        /from\s+['"]\.\.\/(?:\.\.\/)?billing\/(?!ports\.ts)/,
      )
      expect(source, `modules/drg-cn/${rel} must never import legacy src/application/`).not.toMatch(/\.\.\/\.\.\/application\//)
      if (rel.startsWith('domain/')) {
        expect(source, `modules/drg-cn/${rel} must be pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `modules/drg-cn/${rel} must not read process.env`).not.toMatch(/\bprocess\.env\b/)
      }
      if (!rel.startsWith('infra/')) {
        expect(source, `SQL only allowed in infra/: modules/drg-cn/${rel}`).not.toMatch(/\.driver\.prepare\s*\(/)
      }
    }

    // 3. Genuine lazy optional loading: runtime.ts, app.ts, modules/inpatient/module.ts have ZERO static runtime import of modules/drg-cn
    for (const entry of ['runtime.ts', 'app.ts', 'modules/inpatient/module.ts']) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, entry), 'utf8')
      expect(source, `${entry} must not have static value import of modules/drg-cn`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;\n]*from\s+['"][^'"]*modules\/drg-cn/m,
      )
    }

    // 4. Verify disjoint table ownership counts match table-ownership.ts
    const billingCoreTables = getTablesByOwner('billing').filter(t => getTableOwnership(t)?.subModule === undefined)
    const drgCnTables = getTablesByOwner('billing', { subModule: 'drg-cn' })
    expect(drgCnTables).toHaveLength(9)
    expect(billingCoreTables.length).toBeGreaterThan(20)
    expect(billingCoreTables.some(t => drgCnTables.includes(t))).toBe(false)
  })

  it('enforces ModuleHost dependency rules and clean attach/detach lifecycle for billing and optional drg-cn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-billing-drg-host-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'standalone.sqlite'),
    })
    closeCallbacks.push(() => database.close())
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-1',
      scenarioId: 'candidate-fever-outpatient-v3',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
      workspaceName: '测试医院',
    })

    const fhir = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    const commands = new CommandExecutor(database, fhir)
    const identity = new IdentityService(database, {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      commands,
      trustedOrigins: ['http://localhost'],
    })
    const hospitalCatalog = new HospitalPackService({
      referenceProvider: new SqliteReferenceProvider({}),
    })

    const billingRepository = new BillingRepository(database)
    const contextPort = createBillingContextAdapter(database, commands.businessClock)
    const outpatientContext = createBillingOutpatientContextAdapter(database)
    const simulator = createBillingSimulatorAdapter(database)
    const insurance = new InsuranceService({
      repository: billingRepository,
      contextPort,
      commands,
      options: {
        readSource: () => {
          throw new Error('Unused in standalone host boot test')
        },
      },
    })
    const outpatientRefunds = new OutpatientRefunds({
      repository: billingRepository,
      contextPort,
      outpatientContext,
      fhir,
      commands,
      ledger: new RefundLedger({ repository: billingRepository, simulator }),
      payments: new PaymentLedger(billingRepository),
      collections: new PaymentCollection({ repository: billingRepository, contextPort, simulator }),
      investigationBilling: new OutpatientInvestigationBilling({ repository: billingRepository, outpatientContext }),
      now: () => new Date('2026-08-24T09:00:00+08:00'),
      virtualTime: () => '2026-08-24T09:00:00+08:00',
      tokenSecret: 'test-cursor-secret-with-at-least-32-characters',
    })

    let attachedReadPort: DrgMaterialEstimateReadPort | undefined
    const billing = new BillingService({
      insurance,
      outpatientRefunds,
      onAttachDrgReadPort: (port) => {
        attachedReadPort = port
      },
    })
    const stubDrg = createStubDrgCnPort()

    // Missing L1 dependency rejected for billing
    await expect(
      ModuleHost.boot({
        modules: [createIdentityModule({ identity }), createBillingModule({ billing })],
        enabledModules: ['identity', 'billing'],
      }),
    ).rejects.toMatchObject({
      name: ModuleGraphError.name,
      code: 'MISSING_DEPENDENCY',
      moduleId: 'billing',
      missingDependencies: ['hospital-catalog'],
    })

    // Missing billing dependency rejected for drg-cn
    await expect(
      ModuleHost.boot({
        modules: [
          createIdentityModule({ identity }),
          createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
          createDrgCnModule({ drgCn: stubDrg.port }),
        ],
        enabledModules: ['identity', 'hospital-catalog', 'drg-cn'],
      }),
    ).rejects.toMatchObject({
      name: ModuleGraphError.name,
      code: 'MISSING_DEPENDENCY',
      moduleId: 'drg-cn',
      missingDependencies: ['billing'],
    })

    // Boot billing alone without drg-cn (optional loader must NOT be called)
    let loaderCalled = 0
    const optionalLoader = new OptionalModuleLoader([
      ['drg-cn', async () => {
        loaderCalled += 1
        return createDrgCnModule({ drgCn: stubDrg.port })
      }],
    ])
    const hostWithoutDrg = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing }),
      ],
      optionalLoader,
      enabledModules: ['identity', 'hospital-catalog', 'billing'],
    })
    expect(hostWithoutDrg.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing'])
    expect(loaderCalled).toBe(0)
    expect(hostWithoutDrg.ports.resolve(BILLING_PORT)).toBe(billing)
    expect(hostWithoutDrg.ports.has(DRG_CN_PORT)).toBe(false)
    expect(attachedReadPort).toBeUndefined()
    expect((await hostWithoutDrg.healthCheck()).ok).toBe(true)
    await hostWithoutDrg.shutdown()

    // Boot billing + drg-cn via OptionalModuleLoader -> attaches readPort and detaches/closes on shutdown
    const hostWithDrg = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing }),
      ],
      optionalLoader,
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
    })
    expect(loaderCalled).toBe(1)
    expect(hostWithDrg.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing', 'drg-cn'])
    expect(hostWithDrg.ports.resolve(BILLING_PORT)).toBe(billing)
    expect(hostWithDrg.ports.resolve(DRG_CN_PORT)).toBe(stubDrg.port)
    expect(attachedReadPort).toBe(stubDrg.readPort)
    const health = await hostWithDrg.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks['billing']?.ok).toBe(true)
    expect(health.checks['drg-cn']?.ok).toBe(true)

    await hostWithDrg.shutdown()
    expect(attachedReadPort).toBeUndefined()
    expect(stubDrg.closedCount()).toBe(1)

    // Self-assembled drg-cn instantiates real DrgCnService inside register() using kernel unitOfWork + BILLING_PORT
    const uow = new SqliteUnitOfWork({ database, fhir, commands })
    let attachedSelfAssembled: DrgCnService | undefined
    let selfAssembledDetached = 0
    const minimalInpatientContext = new Proxy(
      {
        listCompletedSurgeryAdmissions: () => [],
      } as Partial<DrgInpatientContextPort>,
      {
        get(target, prop, receiver) {
          if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
          if (typeof prop === 'symbol') return undefined
          return () => {
            throw new Error(`Unexpected DrgInpatientContextPort.${String(prop)} call in standalone self-assembly test`)
          }
        },
      },
    ) as DrgInpatientContextPort

    const selfAssemblyLoader = new OptionalModuleLoader([
      ['drg-cn', async () => createDrgCnModule({
        inpatientContext: minimalInpatientContext,
        runtimeContext: createDrgRuntimeContextAdapter(database, fhir),
        rules: null,
        onAttach: (service: DrgCnService) => {
          attachedSelfAssembled = service
        },
        onDetach: () => {
          selfAssembledDetached += 1
        },
      })],
    ])

    // Self-assembly without unitOfWork/commands fails cleanly inside register()
    const noUowHost = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing }),
      ],
      optionalLoader: selfAssemblyLoader,
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
    })
    expect(noUowHost.safeMode).toBe(true)
    expect(noUowHost.lastBootRollback?.failedModuleId).toBe('drg-cn')
    expect(noUowHost.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing'])
    expect(noUowHost.ports.has(DRG_CN_PORT)).toBe(false)
    expect(attachedSelfAssembled).toBeUndefined()
    expect(attachedReadPort).toBeUndefined()
    await noUowHost.shutdown()

    // Self-assembly WITH unitOfWork boots cleanly, instantiates DrgCnService inside register(), and cleans up on shutdown
    const selfAssembledHost = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing }),
      ],
      optionalLoader: selfAssemblyLoader,
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
      unitOfWork: uow,
    })
    expect(selfAssembledHost.safeMode).toBe(false)
    expect(selfAssembledHost.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing', 'drg-cn'])
    const resolvedDrgCn = selfAssembledHost.ports.resolve(DRG_CN_PORT)
    expect(resolvedDrgCn).toBeInstanceOf(DrgCnService)
    expect(attachedSelfAssembled).toBe(resolvedDrgCn)
    expect(attachedReadPort).toBe(resolvedDrgCn.materialEstimateReadPort)
    const selfCloseSpy = vi.spyOn(resolvedDrgCn, 'close')
    const selfRefreshSpy = vi.spyOn(resolvedDrgCn, 'refreshPending')

    await selfAssembledHost.shutdown()
    expect(selfAssembledDetached).toBe(1)
    expect(attachedReadPort).toBeUndefined()
    expect(selfCloseSpy).toHaveBeenCalledTimes(1)
    expect(selfRefreshSpy).not.toHaveBeenCalled()
  })

  it('boots cleanly with optional drg-cn DISABLED: returns 503 MODULE_DISABLED on all DRG routes while full outpatient billing & inpatient admission/order/billing/material-estimate/discharge/archive flows succeed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-drg-disabled-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const referenceDatabasePath = join(directory, 'reference.sqlite')
    const refArtifact = JSON.stringify({
      concepts: [{
        code: 'I10.x09',
        display: '合成临床诊断高血压',
        domain: 'diagnosis',
        id: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
        sourceLocator: 'cn-health:nhc-icd10-clinical@2022.r4:diagnosis:12457',
        status: 'active',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      }],
      medicationProducts: syntheticNhsaMedicationProductSnapshot,
      schemaVersion: '1',
      services: syntheticNhcMedicalServiceSnapshot,
      valueSetEntries: syntheticWstValueSetSnapshot,
    })
    await writeFile(join(directory, 'reference.json'), refArtifact)
    await writeFile(join(directory, 'release.json'), JSON.stringify({
      createdAt: '2026-08-28T00:00:00.000Z',
      releaseId: 'synthetic-clinical-2022',
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'generated',
        artifactPath: 'reference.json',
        checksum: createHash('sha256').update(refArtifact).digest('hex'),
        licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'synthetic-clinical',
        sourceUrl: 'https://example.test/clinical',
        upstreamVersion: '2022',
      }],
    }))
    await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
    await runReferenceDatabaseCli(['import', '--database', referenceDatabasePath, '--manifest', join(directory, 'release.json')])

    const runtime = await createClinMeshRuntime({
      activeReferenceReleaseId: 'synthetic-clinical-2022',
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: {
        async completeJson() {
          return { content: JSON.stringify(persona), model: 'synthetic' }
        },
      },
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'hospital.sqlite'),
      demoPassword: password,
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'billing', 'cds', 'diagnostics', 'pharmacy', 'outpatient', 'inpatient'],
      migrationMode: 'apply',
      patientPersonaModel: 'synthetic',
      referenceDatabasePath,
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    // 1. ModuleHost did NOT load/boot drg-cn
    expect(runtime.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
    ])
    expect(runtime.moduleHost.ports.has(BILLING_PORT)).toBe(true)
    expect(runtime.moduleHost.ports.has(DRG_CN_PORT)).toBe(false)
    expect(runtime.drgCn).toBeUndefined()

    const login = async (name: string) => {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }),
      })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')!.split(';', 1)[0]!
    }

    const admin = await login('admin')
    const registrar = await login('registrar')
    const outpatientDoctor = await login('doctor')
    const cashier = await login('cashier')
    const inpatientDoctor = await login('inpatient-doctor')
    const wardNurse = await login('ward-nurse')
    const medicalRecords = await login('medical-records')
    const medicalInsurance = await login('medical-insurance')

    // 2. Assembly profile reflects drg-cn NOT booted while both billing & drg-cn are implementedInModuleHost
    const profileResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: admin },
    })
    expect(profileResp.status).toBe(200)
    const profile = await profileResp.json() as {
      bootedModuleHostModules: string[]
      availableModules: Array<{ id: string; implementedInModuleHost: boolean }>
    }
    expect(profile.bootedModuleHostModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
    ])
    expect(profile.availableModules.find(m => m.id === 'billing')?.implementedInModuleHost).toBe(true)
    expect(profile.availableModules.find(m => m.id === 'drg-cn')?.implementedInModuleHost).toBe(true)

    const postJson = (cookie: string, path: string, body: unknown, key = randomUUID()) => (
      runtime.app.request(path, {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      })
    )

    // 3. Core outpatient billing flow works cleanly without drg-cn
    useSyntheticLaboratoryCatalog(runtime)
    const visit = await startConsultationCase(runtime, password)
    const encounterId = visit.encounterId
    const caseId = visit.outpatientCaseId

    const startedVisitResp = await postJson(outpatientDoctor, `/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      expectedVersions: {
        [`Encounter/${encounterId}`]: visit.encounterVersion,
        [`Task/${visit.doctorTaskId}`]: '1',
      },
      input: {},
    })
    expect(startedVisitResp.status, await startedVisitResp.clone().text()).toBe(200)
    startVisitResponseSchema.parse(await startedVisitResp.json())

    // Issue an outpatient laboratory request so a pending payable charge exists
    const prereq = await satisfyOutpatientOrderPrerequisites(runtime, outpatientDoctor, caseId)
    const draftResp = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/laboratory-request/draft`, {
      method: 'PUT',
      headers: {
        cookie: outpatientDoctor,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: prereq.encounterVersion },
        input: {
          catalogItemId: 'lab-cbc',
          expectedDraftVersion: 0,
          indicationCode: 'fever',
        },
      }),
    })
    expect(draftResp.status, await draftResp.clone().text()).toBe(200)
    const issueLabResp = await postJson(
      outpatientDoctor,
      `/api/his/v1/encounters/${encounterId}/laboratory-request/actions/issue`,
      {
        expectedVersions: { [`Encounter/${encounterId}`]: prereq.encounterVersion },
        input: { expectedDraftVersion: 1 },
      },
    )
    expect(issueLabResp.status, await issueLabResp.clone().text()).toBe(200)

    // Cashier reads outpatient billing case & insurance state, previews and confirms payment via modules/billing routes
    const opBillingCase = billingCaseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/billing/cases/${caseId}`, { headers: { cookie: cashier } })).json(),
    )
    const labCharge = opBillingCase.charges.find(item => item.category === 'laboratory')
    expect(labCharge).toBeDefined()

    const opInsurance = insuranceStateSchema.parse(
      await (await runtime.app.request(`/api/his/v1/insurance/outpatient/${caseId}`, { headers: { cookie: cashier } })).json(),
    )
    expect(opInsurance.target).toEqual({ kind: 'outpatient', id: caseId })

    const payPreviewResp = await postJson(cashier, '/api/his/v1/payments/actions/preview', {
      expectedVersions: { [`ChargeItem/${labCharge!.chargeItemId}`]: String(labCharge!.chargeVersion) },
      input: {
        caseId,
        category: 'laboratory',
        chargeItemId: labCharge!.chargeItemId,
        simulatorRule: 'success',
      },
    })
    expect(payPreviewResp.status, await payPreviewResp.clone().text()).toBe(200)
    const payPreview = paymentPreviewResponseSchema.parse(await payPreviewResp.json())
    const payConfirmResp = await postJson(cashier, `/api/his/v1/payments/${payPreview.data.previewId}/actions/confirm`, {
      expectedVersions: { [`ChargeItem/${labCharge!.chargeItemId}`]: String(labCharge!.chargeVersion) },
      input: { commitToken: payPreview.data.commitToken },
    })
    expect(payConfirmResp.status, await payConfirmResp.clone().text()).toBe(200)
    const payConfirm = paymentResponseSchema.parse(await payConfirmResp.json())
    expect(payConfirm.data.outcome).toBe('success')

    // 4. Core inpatient admission, order, billing, material-estimates, discharge, settlement & archive flow works WITHOUT drg-cn
    const createdPatient = createPatientResponseSchema.parse(
      await (await postJson(registrar, '/api/his/v1/patients', {
        expectedVersions: {},
        input: {
          birthDate: '1978-04-12',
          gender: 'male',
          identifier: `NO-DRG-${randomUUID().slice(0, 8)}`,
          name: '非DRG综合验证患者',
        },
      })).json(),
    )
    const patient = createdPatient.data.patient

    const regAdmission = await (await postJson(registrar, '/api/his/v1/inpatient/admissions', {
      input: {
        admissionRoute: 'direct',
        depositFen: 100_000,
        expectedEpoch: 'epoch-1',
        patientId: patient.id,
        patientVersion: patient.versionId,
        wardId: 'ward-general',
      },
    })).json() as { data: { admission: { id: string; versionId: string } } }
    const admissionId = regAdmission.data.admission.id
    const admissionPath = `/api/his/v1/inpatient/admissions/${admissionId}`

    const received = await (await postJson(wardNurse, `${admissionPath}/receive`, {
      input: {
        bedId: 'bed-general-1',
        encounterVersion: regAdmission.data.admission.versionId,
      },
    })).json() as { data: { admission: { versionId: string } } }
    let encounterVersion = received.data.admission.versionId

    // ALL DRG HTTP routes return 503 MODULE_DISABLED when drg-cn is disabled
    const drgChecks: Array<{ method: 'GET' | 'POST'; cookie: string; path: string; body?: unknown }> = [
      { method: 'GET', cookie: inpatientDoctor, path: `${admissionPath}/drg/pregroup` },
      { method: 'POST', cookie: inpatientDoctor, path: `${admissionPath}/drg/simulation`, body: {} },
      { method: 'GET', cookie: inpatientDoctor, path: `${admissionPath}/drg/review` },
      { method: 'GET', cookie: inpatientDoctor, path: `${admissionPath}/drg/record-checks` },
      { method: 'GET', cookie: inpatientDoctor, path: `${admissionPath}/drg/record-checks/explanation` },
      { method: 'GET', cookie: medicalInsurance, path: `${admissionPath}/drg/payer-review-preview` },
      { method: 'GET', cookie: medicalInsurance, path: `${admissionPath}/drg/payer-reviews` },
    ]
    for (const check of drgChecks) {
      const resp = await runtime.app.request(check.path, {
        method: check.method,
        headers: {
          cookie: check.cookie,
          origin: 'http://localhost',
          ...(check.body === undefined ? {} : { 'content-type': 'application/json', 'idempotency-key': randomUUID() }),
        },
        ...(check.body === undefined ? {} : { body: JSON.stringify(check.body) }),
      })
      expect(resp.status, `${check.method} ${check.path} should return 503`).toBe(503)
      expect(await resp.json()).toMatchObject({
        error: { code: 'MODULE_DISABLED' },
      })
    }

    // Confirm inpatient diagnosis & issue/verify/complete a service order
    const clinicalCatalog = await (await runtime.app.request(
      '/api/his/v1/inpatient/clinical-catalog',
      { headers: { cookie: inpatientDoctor } },
    )).json() as {
      diagnoses: Array<{ id: string }>
      services: Array<{ id: string; version: number }>
    }
    const diagResp = await postJson(inpatientDoctor, `${admissionPath}/diagnoses/confirm`, {
      input: {
        encounterVersion,
        expectedRevision: 0,
        entries: [{
          admissionCondition: '1',
          catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
          role: 'primary',
        }],
      },
    })
    expect(diagResp.status, await diagResp.clone().text()).toBe(200)
    const diagPayload = await diagResp.json() as { data: { encounterVersion: string } }
    encounterVersion = diagPayload.data.encounterVersion

    const orderResp = await postJson(inpatientDoctor, `${admissionPath}/orders/issue`, {
      input: {
        duration: 'temporary',
        encounterVersion,
        selection: {
          kind: 'service',
          quantity: 1,
          serviceId: clinicalCatalog.services[0]!.id,
          serviceVersion: clinicalCatalog.services[0]!.version,
        },
      },
    })
    expect(orderResp.status, await orderResp.clone().text()).toBe(200)
    const order = (await orderResp.json() as { data: { orders: Array<{ id: string; version: number }> } }).data.orders[0]!

    const verifiedOrderResp = await postJson(wardNurse, `${admissionPath}/orders/verify`, {
      input: { expectedOrderVersion: order.version, orderId: order.id },
    })
    expect(verifiedOrderResp.status, await verifiedOrderResp.clone().text()).toBe(200)
    const verifiedOrder = await verifiedOrderResp.json() as { data: { executions: Array<{ id: string; version: number }> } }
    const execution = verifiedOrder.data.executions[0]!

    const completedExec = await postJson(wardNurse, `${admissionPath}/executions/complete`, {
      input: { executionId: execution.id, expectedExecutionVersion: execution.version },
    })
    expect(completedExec.status, await completedExec.clone().text()).toBe(200)

    // Billing-owned inpatient payments & material-estimates read endpoints work cleanly without drg-cn
    const ipPayments = inpatientPaymentsSchema.parse(
      await (await runtime.app.request(`${admissionPath}/payments`, { headers: { cookie: cashier } })).json(),
    )
    expect(ipPayments.depositFen).toBe(100_000)

    const materialEstimates = inpatientMaterialEstimatesSchema.parse(
      await (await runtime.app.request(`${admissionPath}/material-estimates`, { headers: { cookie: inpatientDoctor } })).json(),
    )
    expect(materialEstimates.admissionId).toBe(admissionId)

    // Billing-owned inpatient material reservations work cleanly without drg-cn
    const reservationsResp = await runtime.app.request(`${admissionPath}/material-reservations`, {
      headers: { cookie: inpatientDoctor },
    })
    expect(reservationsResp.status).toBe(200)
    expect(await reservationsResp.json()).toMatchObject({ admissionId, reservations: [] })

    // Discharge -> depart -> settle -> clear -> record submit/review/archive (drg_result_json = null)
    const dischargeIssued = inpatientDischargeResponseSchema.parse(
      await (await postJson(inpatientDoctor, `${admissionPath}/discharge/issue`, {
        input: { encounterVersion, reason: '非DRG路径完成治疗' },
      })).json(),
    )
    encounterVersion = dischargeIssued.data.admission.versionId

    const departed = inpatientDischargeResponseSchema.parse(
      await (await postJson(wardNurse, `${admissionPath}/discharge/depart`, {
        input: { departureMethod: 'home', encounterVersion, reason: '核对出区' },
      })).json(),
    )
    encounterVersion = departed.data.admission.versionId

    const settlementPreview = inpatientSettlementPreviewSchema.parse(
      await (await runtime.app.request(`${admissionPath}/discharge/preview`, { headers: { cookie: cashier } })).json(),
    )
    expect(settlementPreview.chargesFen).toBeGreaterThan(0)
    expect(settlementPreview.balanceFen).toBeLessThan(0)

    // Refund excess deposit via modules/billing inpatient refund routes before settlement
    const refundPreviewResp = await postJson(cashier, `${admissionPath}/refunds/preview`, {
      input: {
        amountFen: -settlementPreview.balanceFen,
        simulatorRule: 'success',
        sourceId: ipPayments.sources[0]!.id,
      },
    })
    expect(refundPreviewResp.status, await refundPreviewResp.clone().text()).toBe(200)
    const refundPreview = await refundPreviewResp.json() as { data: { commitToken: string; previewId: string } }
    const refundConfirm = await postJson(cashier, `${admissionPath}/refunds/confirm`, {
      input: {
        commitToken: refundPreview.data.commitToken,
        previewId: refundPreview.data.previewId,
      },
    })
    expect(refundConfirm.status, await refundConfirm.clone().text()).toBe(200)

    const ipPaymentsAfterRefund = inpatientPaymentsSchema.parse(
      await (await runtime.app.request(`${admissionPath}/payments`, { headers: { cookie: cashier } })).json(),
    )
    expect(ipPaymentsAfterRefund.remainingFen).toBe(0)
    expect(ipPaymentsAfterRefund.refunds).toHaveLength(1)

    const settlementPreviewAfterRefund = inpatientSettlementPreviewSchema.parse(
      await (await runtime.app.request(`${admissionPath}/discharge/preview`, { headers: { cookie: cashier } })).json(),
    )

    const settledResp = await postJson(cashier, `${admissionPath}/discharge/settle`, {
      input: {
        encounterVersion: settlementPreviewAfterRefund.encounterVersion,
        expectedBalanceFen: settlementPreviewAfterRefund.balanceFen,
        expectedChargesFen: settlementPreviewAfterRefund.chargesFen,
        fingerprint: settlementPreviewAfterRefund.fingerprint,
      },
    })
    expect(settledResp.status, await settledResp.clone().text()).toBe(200)
    const settled = inpatientSettlementResponseSchema.parse(await settledResp.json())
    encounterVersion = settled.data.encounterVersion

    const clearedResp = await postJson(wardNurse, `${admissionPath}/discharge/clear`, {
      input: { encounterVersion, reason: '结清清床' },
    })
    expect(clearedResp.status, await clearedResp.clone().text()).toBe(200)
    const cleared = inpatientDischargeResponseSchema.parse(await clearedResp.json())
    expect(cleared.data.admission.status).toBe('cleared')

    const recordBefore = inpatientRecordSchema.parse(
      await (await runtime.app.request(`${admissionPath}/record`, { headers: { cookie: inpatientDoctor } })).json(),
    )
    const submittedRecordResp = await postJson(inpatientDoctor, `${admissionPath}/record/submit`, {
      input: {
        expectedRevision: 0,
        expectedSourcesHash: recordBefore.sourcesHash,
        mainProcedureExecutionId: null,
      },
    })
    expect(submittedRecordResp.status, await submittedRecordResp.clone().text()).toBe(200)
    const submittedRecord = await submittedRecordResp.json() as {
      data: { revision: { revision: number }; sourcesHash: string }
    }
    const reviewedRecord = await postJson(medicalRecords, `${admissionPath}/record/review`, {
      input: {
        expectedRevision: submittedRecord.data.revision.revision,
        expectedSourcesHash: submittedRecord.data.sourcesHash,
        outcome: 'approved',
      },
    })
    expect(reviewedRecord.status, await reviewedRecord.clone().text()).toBe(200)
    const archivedRecord = await postJson(medicalRecords, `${admissionPath}/record/archive`, {
      input: {
        expectedRevision: submittedRecord.data.revision.revision,
        expectedSourcesHash: submittedRecord.data.sourcesHash,
      },
    })
    expect(archivedRecord.status, await archivedRecord.clone().text()).toBe(200)
    const archivedRow = runtime.database.driver.prepare(
      'SELECT drg_result_json FROM inpatient_record_archive WHERE admission_id = ?',
    ).get(admissionId) as { drg_result_json: string | null } | undefined
    expect(archivedRow).toEqual({ drg_result_json: null })
    const archivedDetail = await (await runtime.app.request(admissionPath, {
      headers: { cookie: medicalRecords },
    })).json() as { admission: { recordStatus: string } }
    expect(archivedDetail.admission.recordStatus).toBe('archived')

    // Background dispatch & clean shutdown succeed with drg-cn disabled
    await runtime.dispatchPending()
    await runtime.close()
    runtimes.pop()
  })

  it('boots billing + drg-cn by default with CSRF guards, and persists disabling drg-cn via RuntimeAssemblyProfile across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-drg-toggle-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const sharedOptions: CreateClinMeshRuntimeOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'hospital.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    }

    const runtime1 = await createClinMeshRuntime(sharedOptions)
    runtimes.push(runtime1)

    // 1. Default boot loads both billing and drg-cn
    expect(runtime1.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])
    expect(runtime1.moduleHost.ports.resolve(BILLING_PORT)).toBe(runtime1.billing)
    expect(runtime1.moduleHost.ports.resolve(DRG_CN_PORT)).toBe(runtime1.drgCn)

    const signIn = async (rt: typeof runtime1, name: string) => {
      const resp = await rt.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('set-cookie')!.split(';', 1)[0]!
    }

    const adminCookie = await signIn(runtime1, 'admin')
    const doctorCookie = await signIn(runtime1, 'inpatient-doctor')

    // 2. CSRF protection active on both billing and drg-cn mounted mutation routes
    const untrustedBilling = await runtime1.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({}),
    })
    expect(untrustedBilling.status).toBe(403)
    expect(await untrustedBilling.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    const untrustedDrg = await runtime1.app.request('/api/his/v1/inpatient/admissions/adm-1/drg/simulation', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    expect(untrustedDrg.status).toBe(403)
    expect(await untrustedDrg.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    // 3. Disable optional module drg-cn via PUT /api/assembly/v1/profile and restart
    const currentProfile = await (await runtime1.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })).json() as { activeModules: string[] }
    expect(currentProfile.activeModules).toContain('drg-cn')

    const disableResp = await runtime1.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        enabledModules: currentProfile.activeModules.filter(id => id !== 'drg-cn'),
      }),
    })
    expect(disableResp.status).toBe(200)
    expect(await disableResp.json()).toMatchObject({
      requiresRestart: true,
      hotApplicableOnNewEpoch: false,
    })

    await runtime1.close()
    runtimes.pop()

    // 4. Restart on the same directory -> persisted profile disables drg-cn automatically
    const runtime2 = await createClinMeshRuntime(sharedOptions)
    runtimes.push(runtime2)
    expect(runtime2.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])
    expect(runtime2.drgCn).toBeUndefined()

    const doctorCookie2 = await signIn(runtime2, 'inpatient-doctor')
    const disabledDrgResp = await runtime2.app.request('/api/his/v1/inpatient/admissions/adm-1/drg/pregroup', {
      headers: { cookie: doctorCookie2 },
    })
    expect(disabledDrgResp.status).toBe(503)
    expect(await disabledDrgResp.json()).toMatchObject({
      error: { code: 'MODULE_DISABLED' },
    })
  })

  it('cleans up timers, listeners, modules, and SQLite handles with zero lingering intervals when createClinMeshRuntime fails during boot', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-boot-fail-'))
    temporaryDirectories.push(directory)

    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      if (handle !== undefined) activeTimers.delete(handle as ReturnType<typeof setInterval>)
      realClearInterval(handle)
    })
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // Sub-case 1: ModuleHost.boot rejects while autoDispatchIntervalMs is configured
      const bootSpy = vi.spyOn(ModuleHost, 'boot').mockRejectedValueOnce(new Error('Simulated ModuleHost.boot failure'))
      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 5,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'boot-fail-1.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })).rejects.toThrow('Simulated ModuleHost.boot failure')
      bootSpy.mockRestore()
      expect(activeTimers.size).toBe(0)

      // Sub-case 2: Failure after ModuleHost.boot and createApp (e.g. attachHttpDispatcher) tears down moduleHost, drgCn, billing, DB, and leaves zero intervals
      const drgCloseSpy = vi.spyOn(DrgCnService.prototype, 'close')
      const attachSpy = vi.spyOn(AgentSessionService.prototype, 'attachHttpDispatcher').mockImplementationOnce(() => {
        throw new Error('Simulated late boot failure')
      })
      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 5,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'boot-fail-2.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })).rejects.toThrow('Simulated late boot failure')
      attachSpy.mockRestore()

      expect(activeTimers.size).toBe(0)
      expect(drgCloseSpy).toHaveBeenCalled()
      drgCloseSpy.mockRestore()

      // Sub-case 3: Failure mid-way inside kernel post-start timer setup tears down earlier timers, usage subscription, moduleHost, drgCn & DB
      const drgCloseSpy3 = vi.spyOn(DrgCnService.prototype, 'close')
      let subscribeUnsubscribeCalls = 0
      const realSubscribe = ModelUsageService.prototype.subscribe
      const subscribeSpy = vi.spyOn(ModelUsageService.prototype, 'subscribe').mockImplementation(function (this: ModelUsageService, listener) {
        const rawUnsub = realSubscribe.call(this, listener)
        return () => {
          subscribeUnsubscribeCalls += 1
          rawUnsub()
        }
      })
      let setIntervalAttempt = 0
      setIntervalSpy.mockImplementation(((...args: Parameters<typeof setInterval>) => {
        setIntervalAttempt += 1
        if (setIntervalAttempt === 2) {
          throw new Error('Simulated kernel timer startup failure')
        }
        const handle = realSetInterval(...args)
        activeTimers.add(handle)
        return handle
      }) as typeof setInterval)

      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 5,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'boot-fail-3.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })).rejects.toThrow('Simulated kernel timer startup failure')

      expect(activeTimers.size).toBe(0)
      expect(subscribeUnsubscribeCalls).toBe(1)
      expect(drgCloseSpy3).toHaveBeenCalled()
      subscribeSpy.mockRestore()
      drgCloseSpy3.mockRestore()

      // Wait multiple autoDispatch intervals to confirm zero timer callbacks hit the closed DB
      await new Promise(resolveTimer => setTimeout(resolveTimer, 40))
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      for (const timer of activeTimers) realClearInterval(timer)
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    }
  })

  it('starts centralized timers and model-usage recovery subscription only after all enabled modules finish start() and preserves autoDispatchIntervalMs semantics', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-post-start-timers-'))
    temporaryDirectories.push(directory)

    const lifecycleTrace: string[] = []
    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      lifecycleTrace.push(`kernel:setInterval:${String(args[1])}`)
      const handle = realSetInterval(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      if (handle !== undefined) activeTimers.delete(handle as ReturnType<typeof setInterval>)
      realClearInterval(handle)
    })
    const realSubscribe = ModelUsageService.prototype.subscribe
    const subscribeSpy = vi.spyOn(ModelUsageService.prototype, 'subscribe').mockImplementation(function (this: ModelUsageService, listener) {
      lifecycleTrace.push('kernel:modelUsage.subscribe')
      return realSubscribe.call(this, listener)
    })

    try {
      // 1. With autoDispatchIntervalMs set: module register -> link -> start finish BEFORE subscription + all 3 centralized timers
      const runtimeWithAutoDispatch = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 25,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'post-start-on.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
        optionalModuleLoaders: {
          voice: async () => {
            const { createVoiceModule } = await import('../src/modules/voice/index.ts')
            const base = createVoiceModule()
            return {
              ...base,
              async register(ctx) {
                lifecycleTrace.push('module:voice:register')
                return await base.register(ctx)
              },
              link() {
                lifecycleTrace.push('module:voice:link')
              },
              start() {
                lifecycleTrace.push('module:voice:start')
              },
            }
          },
        },
      })
      runtimes.push(runtimeWithAutoDispatch)

      expect(lifecycleTrace).toEqual([
        'module:voice:register',
        'module:voice:link',
        'module:voice:start',
        'kernel:setInterval:60000',
        'kernel:modelUsage.subscribe',
        'kernel:setInterval:25',
        'kernel:setInterval:25',
        'kernel:setInterval:3600000',
        'kernel:setInterval:3600000',
        'kernel:setInterval:15000',
        'kernel:setInterval:60000',
      ])
      expect(activeTimers.size).toBe(7)
      expect(runtimeWithAutoDispatch.voice).toBeDefined()
      await runtimeWithAutoDispatch.close()
      runtimes.pop()
      expect(activeTimers.size).toBe(0)

      // 2. Without autoDispatchIntervalMs: retention compaction + inbound heartbeat timers start
      lifecycleTrace.length = 0
      const runtimeManualDispatch = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'post-start-manual.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })
      runtimes.push(runtimeManualDispatch)
      expect(lifecycleTrace).toEqual([
        'kernel:setInterval:60000',
        'kernel:modelUsage.subscribe',
        'kernel:setInterval:3600000',
        'kernel:setInterval:3600000',
        'kernel:setInterval:15000',
        'kernel:setInterval:60000',
      ])
      expect(activeTimers.size).toBe(5)
      await runtimeManualDispatch.close()
      runtimes.pop()
      expect(activeTimers.size).toBe(0)
    } finally {
      for (const timer of activeTimers) realClearInterval(timer)
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
      subscribeSpy.mockRestore()
    }
  })

  it('detaches drg-cn symmetrically and unsubscribes command listeners on both moduleHost.shutdown() and runtime.close()', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-drg-detach-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`

    const runtime1 = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'detach-1.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime1)

    expect(runtime1.inpatient.drgEnabled).toBe(true)
    expect(runtime1.drgCn).toBeDefined()

    const refreshSpy = vi.spyOn(runtime1.drgCn!, 'refreshPending')
    const registrarContext = {
      actorId: 'actor-registrar',
      epoch: 'epoch-1',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-registrar',
      practitionerRoleId: 'practitioner-role-registrar',
      roleCode: 'registrar',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    }

    // While drg-cn is booted, committed commands with effects invoke its single consolidated listener once
    runtime1.workflow.createPatient({
      context: registrarContext,
      expectedVersions: {},
      idempotencyKey: `before-shutdown-${randomUUID()}`,
      patient: {
        birthDate: '1980-01-01',
        gender: 'male',
        identifier: `DETACH-1-${randomUUID().slice(0, 8)}`,
        name: '关闭前测试患者',
      },
    })
    expect(refreshSpy).toHaveBeenCalledTimes(1)

    // moduleHost.shutdown() must symmetrically detach inpatient.drgEnabled and remove drgCn command listeners
    await runtime1.moduleHost.shutdown()
    expect(runtime1.inpatient.drgEnabled).toBe(false)

    refreshSpy.mockClear()
    runtime1.workflow.createPatient({
      context: registrarContext,
      expectedVersions: {},
      idempotencyKey: `after-shutdown-${randomUUID()}`,
      patient: {
        birthDate: '1980-01-02',
        gender: 'female',
        identifier: `DETACH-2-${randomUUID().slice(0, 8)}`,
        name: '关闭后测试患者',
      },
    })
    expect(refreshSpy).not.toHaveBeenCalled()

    await runtime1.close()
    runtimes.pop()

    // runtime.close() directly also detaches inpatient.drgEnabled and closes drgCn
    const runtime2 = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'detach-2.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime2)

    expect(runtime2.inpatient.drgEnabled).toBe(true)
    const closeSpy = vi.spyOn(runtime2.drgCn!, 'close')
    await runtime2.close()
    runtimes.pop()

    expect(runtime2.inpatient.drgEnabled).toBe(false)
    expect(closeSpy).toHaveBeenCalled()
  })

  it('cleanly closes and detaches drgCn when drg-cn fails during register() and ModuleHost enters Safe-Mode Rollback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-drg-rollback-'))
    temporaryDirectories.push(directory)

    const drgCloseSpy = vi.spyOn(DrgCnService.prototype, 'close')
    const drgRefreshSpy = vi.spyOn(DrgCnService.prototype, 'refreshPending')
    const originalRegister = PortRegistry.prototype.register
    const registerSpy = vi.spyOn(PortRegistry.prototype, 'register').mockImplementation(
      function (this: PortRegistry, token, implementation, opts) {
        if (token === DRG_CN_PORT) {
          throw new Error('Simulated drg-cn register() failure')
        }
        return originalRegister.call(this, token, implementation, opts)
      },
    )

    try {
      const runtime = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'rollback.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })
      runtimes.push(runtime)

      expect(runtime.moduleHost.safeMode).toBe(true)
      expect(runtime.moduleHost.lastBootRollback?.failedModuleId).toBe('drg-cn')
      expect(runtime.moduleHost.bootedModules).not.toContain('drg-cn')
      expect(runtime.moduleHost.ports.has(DRG_CN_PORT)).toBe(false)
      expect(runtime.inpatient.drgEnabled).toBe(false)
      expect(runtime.drgCn).toBeUndefined()
      expect(drgCloseSpy).toHaveBeenCalled()

      // Committed commands after Safe-Mode Rollback must NOT trigger leaked drg-cn listeners
      drgRefreshSpy.mockClear()
      runtime.workflow.createPatient({
        context: {
          actorId: 'actor-registrar',
          epoch: 'epoch-1',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-registrar',
          practitionerRoleId: 'practitioner-role-registrar',
          roleCode: 'registrar',
          scenarioRunId: 'scenario-run-1',
          workspaceId: 'workspace-demo',
        },
        expectedVersions: {},
        idempotencyKey: `safe-mode-patient-${randomUUID()}`,
        patient: {
          birthDate: '1982-06-15',
          gender: 'male',
          identifier: `SAFE-MODE-${randomUUID().slice(0, 8)}`,
          name: '安全模式回滚患者',
        },
      })
      expect(drgRefreshSpy).not.toHaveBeenCalled()

      await runtime.close()
      runtimes.pop()
    } finally {
      registerSpy.mockRestore()
      drgCloseSpy.mockRestore()
      drgRefreshSpy.mockRestore()
    }
  })

  it('loads explicit reviewed DRG rules in drg-cn self-assembly, refuses boot fail-closed on tampered review, and keeps partial failure & close() symmetrical', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-drg-reviewed-rules-'))
    temporaryDirectories.push(directory)

    const drgRulesDirectory = join(directory, 'drg-rules')
    await mkdir(drgRulesDirectory)
    const groups = [
      { level: 'MDC', code: 'MDCR', name: '合成系统', parentCode: null },
      { level: 'ADRG', code: 'RA1', name: '合成高血压组', parentCode: 'MDCR' },
      { level: 'DRG', code: 'RA15', name: '合成高血压组，不伴合并症或并发症', parentCode: 'RA1' },
    ]
    const jsText = syntheticDrgSource()
    const complicationTables = { CC: {}, MCC: {}, CCE: {}, SS_VALID: [] }
    const files = prepareDrgRulesPackage({
      groups,
      jsText,
      complicationTables,
      input: syntheticDrgIdentity(jsText, groups, complicationTables),
      releaseId: 'synthetic-drg-module-test',
      sourceVersion: 'synthetic-v2-module-test',
    })
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(drgRulesDirectory, name), content)
    }

    const evidence = { status: 'verified', evidence: ['synthetic:module-test'] }
    const validReviewPath = join(directory, 'drg-review-valid.json')
    await writeFile(validReviewPath, JSON.stringify({
      schemaVersion: 'clinmesh.drg-rules-review.v1',
      scope: 'hospital-simulation',
      releaseId: 'synthetic-drg-module-test',
      sourceVersion: 'synthetic-v2-module-test',
      manifestSha256: createHash('sha256').update(files['manifest.json']!).digest('hex'),
      referenceReleaseId: 'synthetic-drg-module-test',
      reviewedBy: 'synthetic-test-reviewer',
      reviewedAt: '2026-10-26T00:00:00.000Z',
      checks: {
        usageTerms: evidence,
        codingCompatibility: evidence,
        sourceApplicability: evidence,
        algorithmValidation: evidence,
      },
    }))

    const tamperedReviewPath = join(directory, 'drg-review-tampered.json')
    await writeFile(tamperedReviewPath, JSON.stringify({
      schemaVersion: 'clinmesh.drg-rules-review.v1',
      scope: 'hospital-simulation',
      releaseId: 'synthetic-drg-module-test',
      sourceVersion: 'synthetic-v2-module-test',
      manifestSha256: '0'.repeat(64),
      referenceReleaseId: 'synthetic-drg-module-test',
      reviewedBy: 'synthetic-test-reviewer',
      reviewedAt: '2026-10-26T00:00:00.000Z',
      checks: {
        usageTerms: evidence,
        codingCompatibility: evidence,
        sourceApplicability: evidence,
        algorithmValidation: evidence,
      },
    }))

    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'standalone.sqlite'),
    })
    closeCallbacks.push(() => database.close())
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-1',
      scenarioId: 'candidate-fever-outpatient-v3',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
      workspaceName: 'DRG 规则包测试医院',
    })
    const fhir = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    const commands = new CommandExecutor(database, fhir)
    const uow = new SqliteUnitOfWork({ database, fhir, commands })
    const identity = new IdentityService(database, {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      commands,
      trustedOrigins: ['http://localhost'],
    })
    const hospitalCatalog = new HospitalPackService({
      referenceProvider: new SqliteReferenceProvider({}),
    })
    const billingRepository = new BillingRepository(database)
    const contextPort = createBillingContextAdapter(database, commands.businessClock)
    const outpatientContext = createBillingOutpatientContextAdapter(database)
    const simulator = createBillingSimulatorAdapter(database)
    const insurance = new InsuranceService({
      repository: billingRepository,
      contextPort,
      commands,
      options: {
        readSource: () => {
          throw new Error('Unused in reviewed DRG rules module test')
        },
      },
    })
    const outpatientRefunds = new OutpatientRefunds({
      repository: billingRepository,
      contextPort,
      outpatientContext,
      fhir,
      commands,
      ledger: new RefundLedger({ repository: billingRepository, simulator }),
      payments: new PaymentLedger(billingRepository),
      collections: new PaymentCollection({ repository: billingRepository, contextPort, simulator }),
      investigationBilling: new OutpatientInvestigationBilling({ repository: billingRepository, outpatientContext }),
      now: () => new Date('2026-08-24T09:00:00+08:00'),
      virtualTime: () => '2026-08-24T09:00:00+08:00',
      tokenSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    let attachedReadPort: DrgMaterialEstimateReadPort | undefined
    const billing = new BillingService({
      insurance,
      outpatientRefunds,
      onAttachDrgReadPort: (port) => {
        attachedReadPort = port
      },
    })
    const minimalInpatientContext = new Proxy(
      { listCompletedSurgeryAdmissions: () => [] } as Partial<DrgInpatientContextPort>,
      {
        get(target, prop, receiver) {
          if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
          if (typeof prop === 'symbol') return undefined
          return () => {
            throw new Error(`Unexpected DrgInpatientContextPort.${String(prop)} call`)
          }
        },
      },
    ) as DrgInpatientContextPort

    // 1. Valid reviewed DRG rules package loads cleanly in self-assembly and exposes rulesLoaded: true
    let detachCalls = 0
    const validHost = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing, closeOnShutdown: false }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['drg-cn', async () => createDrgCnModule({
          inpatientContext: minimalInpatientContext,
          runtimeContext: createDrgRuntimeContextAdapter(database, fhir),
          rulesDirectory: drgRulesDirectory,
          rulesReviewPath: validReviewPath,
          activeReferenceReleaseId: 'synthetic-drg-module-test',
          onDetach: () => {
            detachCalls += 1
          },
        })],
      ]),
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
      unitOfWork: uow,
    })
    expect(validHost.safeMode).toBe(false)
    expect(validHost.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing', 'drg-cn'])
    const resolvedDrg = validHost.ports.resolve(DRG_CN_PORT)
    expect(resolvedDrg).toBeInstanceOf(DrgCnService)
    expect(resolvedDrg.rules).not.toBeNull()
    const validHealth = await validHost.healthCheck()
    expect(validHealth.checks['drg-cn']).toMatchObject({
      ok: true,
      details: { rulesLoaded: true },
    })
    await validHost.shutdown()
    expect(detachCalls).toBe(1)
    expect(attachedReadPort).toBeUndefined()

    // 2. Tampered review refuses standalone ModuleHost.boot fail-closed with FatalModuleConfigurationError (no Safe Mode!)
    let tamperedBootError: unknown
    try {
      await ModuleHost.boot({
        modules: [
          createIdentityModule({ identity }),
          createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
          createBillingModule({ billing, closeOnShutdown: false }),
        ],
        optionalLoader: new OptionalModuleLoader([
          ['drg-cn', async () => createDrgCnModule({
            inpatientContext: minimalInpatientContext,
            runtimeContext: createDrgRuntimeContextAdapter(database, fhir),
            rulesDirectory: drgRulesDirectory,
            rulesReviewPath: tamperedReviewPath,
            activeReferenceReleaseId: 'synthetic-drg-module-test',
          })],
        ]),
        enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
        unitOfWork: uow,
      })
    } catch (error) {
      tamperedBootError = error
    }
    expect(tamperedBootError).toBeInstanceOf(FatalModuleConfigurationError)
    expect(tamperedBootError).toMatchObject({
      code: 'FATAL_MODULE_CONFIGURATION',
      moduleId: 'drg-cn',
    })
    expect((tamperedBootError as FatalModuleConfigurationError).cause).toBeInstanceOf(Error)
    expect(attachedReadPort).toBeUndefined()

    // 3. Explicit rulesReviewPath without rulesDirectory also refuses boot fail-closed
    await expect(ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
        createBillingModule({ billing, closeOnShutdown: false }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['drg-cn', async () => createDrgCnModule({
          inpatientContext: minimalInpatientContext,
          runtimeContext: createDrgRuntimeContextAdapter(database, fhir),
          rulesReviewPath: validReviewPath,
        })],
      ]),
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
      unitOfWork: uow,
    })).rejects.toBeInstanceOf(FatalModuleConfigurationError)

    // 4. Full createClinMeshRuntime with tampered drgRulesReviewPath refuses boot fail-closed with zero leaked timers
    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      if (handle !== undefined) activeTimers.delete(handle as ReturnType<typeof setInterval>)
      realClearInterval(handle)
    })
    try {
      await expect(createClinMeshRuntime({
        activeReferenceReleaseId: 'synthetic-drg-module-test',
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 25,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'tampered-runtime.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        drgRulesDirectory,
        drgRulesReviewPath: tamperedReviewPath,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })).rejects.toMatchObject({
        name: 'FatalModuleConfigurationError',
        code: 'FATAL_MODULE_CONFIGURATION',
        moduleId: 'drg-cn',
      })
      expect(activeTimers.size).toBe(0)
    } finally {
      for (const timer of activeTimers) realClearInterval(timer)
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }

    // 5. Symmetrical partial-failure cleanup & idempotent close(): when attachDrgReadPort throws, neither onDetach nor detachDrgReadPort fires, while drgCn.close() runs
    let partialDetachCalls = 0
    const detachSpy = vi.spyOn(billing, 'detachDrgReadPort')
    const attachThrowSpy = vi.spyOn(billing, 'attachDrgReadPort').mockImplementationOnce(() => {
      throw new Error('Simulated attachDrgReadPort failure')
    })
    const stubDrg = createStubDrgCnPort()
    const failingDef = createDrgCnModule({
      drgCn: stubDrg.port,
      onDetach: () => {
        partialDetachCalls += 1
      },
    })
    try {
      const partialHost = await ModuleHost.boot({
        modules: [
          createIdentityModule({ identity }),
          createHospitalCatalogModule({ hospitalPackService: hospitalCatalog }),
          createBillingModule({ billing, closeOnShutdown: false }),
        ],
        optionalLoader: new OptionalModuleLoader([['drg-cn', async () => failingDef]]),
        enabledModules: ['identity', 'hospital-catalog', 'billing', 'drg-cn'],
      })
      expect(partialHost.safeMode).toBe(true)
      expect(partialDetachCalls).toBe(0)
      expect(detachSpy).not.toHaveBeenCalled()
      expect(stubDrg.closedCount()).toBe(1)
      await partialHost.shutdown()
    } finally {
      attachThrowSpy.mockRestore()
      detachSpy.mockRestore()
    }

    // Direct close() idempotency on returned ModuleInstance
    const stubDrg2 = createStubDrgCnPort()
    let idempotentDetachCalls = 0
    const directDef = createDrgCnModule({
      drgCn: stubDrg2.port,
      onDetach: () => {
        idempotentDetachCalls += 1
      },
    })
    const directPorts = new PortRegistry()
    directPorts.register(
      (await import('../src/modules/hospital-catalog/ports.ts')).HOSPITAL_CATALOG_PORT,
      {} as never,
      { providerModuleId: 'hospital-catalog' },
    )
    directPorts.register(BILLING_PORT, billing, { providerModuleId: 'billing' })
    const directOutbox = new OutboxHandlerRegistry()
    const instance = await directDef.register({
      moduleId: 'drg-cn',
      worldMode: 'sandbox',
      kernel: { outbox: directOutbox },
      ports: directPorts,
      outbox: directOutbox,
      mountRoutes: () => undefined,
      registerHealthCheck: () => undefined,
    })
    instance?.close?.()
    instance?.close?.()
    expect(idempotentDetachCalls).toBe(1)
    expect(stubDrg2.closedCount()).toBe(1)
  })

  it('rejects negative, NaN, or infinite autoDispatchIntervalMs with RangeError and preserves dual errors in runtime.close()', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-auto-dispatch-validation-'))
    temporaryDirectories.push(directory)

    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      if (handle !== undefined) activeTimers.delete(handle as ReturnType<typeof setInterval>)
      realClearInterval(handle)
    })

    try {
      for (const invalidInterval of [-1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await expect(createClinMeshRuntime({
          authBaseUrl: 'http://localhost',
          authSecret: 'test-auth-secret-with-at-least-32-characters',
          autoDispatchIntervalMs: invalidInterval,
          cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
          databasePath: join(directory, `invalid-${String(invalidInterval)}.sqlite`),
          demoPassword: `Test-${randomUUID()}-Aa1!`,
          migrationMode: 'apply',
          trustedOrigins: ['http://localhost'],
        })).rejects.toBeInstanceOf(RangeError)
      }
      expect(activeTimers.size).toBe(0)

      // autoDispatchIntervalMs: 0 remains accepted (existing semantics)
      const zeroRuntime = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        autoDispatchIntervalMs: 0,
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'zero-interval.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })
      runtimes.push(zeroRuntime)
      expect(activeTimers.size).toBe(7)
      await zeroRuntime.close()
      runtimes.pop()
      expect(activeTimers.size).toBe(0)

      // When BOTH stopKernelStartupTasks() and teardown throw during runtime.close(), AggregateError preserves both errors
      const kernelStopErr = new Error('kernel-stop-boom')
      const teardownErr = new Error('host-shutdown-boom')
      const realStartKernelTasks = ModuleHost.prototype.startKernelTasks
      const startKernelTasksSpy = vi.spyOn(ModuleHost.prototype, 'startKernelTasks').mockImplementationOnce(
        function (this: ModuleHost, tasks) {
          const stop = realStartKernelTasks.call(this, tasks)
          return () => {
            stop()
            throw kernelStopErr
          }
        },
      )
      const dualErrRuntime = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'dual-close-error.sqlite'),
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      })
      startKernelTasksSpy.mockRestore()
      const realShutdown = dualErrRuntime.moduleHost.shutdown.bind(dualErrRuntime.moduleHost)
      vi.spyOn(dualErrRuntime.moduleHost, 'shutdown').mockImplementationOnce(async () => {
        await realShutdown()
        throw teardownErr
      })

      let caughtCloseError: unknown
      try {
        await dualErrRuntime.close()
      } catch (error) {
        caughtCloseError = error
      }
      expect(caughtCloseError).toBeInstanceOf(AggregateError)
      expect((caughtCloseError as AggregateError).errors).toEqual([kernelStopErr, teardownErr])
      expect(activeTimers.size).toBe(0)
    } finally {
      for (const timer of activeTimers) realClearInterval(timer)
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }
  })
})
