import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  acknowledgeExaminationReportResponseSchema,
  acknowledgeImagingReportResponseSchema,
  acknowledgeLaboratoryReportResponseSchema,
  acknowledgePathologyReportResponseSchema,
  caseExaminationServiceCatalogSchema,
  caseImagingServiceCatalogSchema,
  casePathologyServiceCatalogSchema,
  doctorCaseDetailSchema,
  examinationRequestDraftResponseSchema,
  imagingRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  issueImagingRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryServiceSnapshotSchema,
  pathologyRequestDraftResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { imagingStudyViewSchema } from '@clinmesh/contracts/imaging'
import { inpatientCommandResponseSchema, inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import { inpatientAngiographyReportsSchema } from '@clinmesh/contracts/inpatient-angiography'
import {
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { inpatientSurgeryResponseSchema } from '@clinmesh/contracts/inpatient-surgery'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  CommandExecutor,
  FhirRepository,
  ModuleGraphError,
  ModuleHost,
  WorkspaceRepository,
  applyMigrations,
  getTableOwnership,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  BillingRepository,
  BillingService,
  InsuranceService,
  OutpatientInvestigationBilling,
  OutpatientRefunds,
  PaymentCollection,
  PaymentLedger,
  RefundLedger,
  createBillingModule,
} from '../src/modules/billing/index.ts'
import { CANONICAL_MODULE_CATALOG } from '../src/modules/data-governance/domain/schemas.ts'
import {
  DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
  DIAGNOSTICS_DOMAIN_EVENTS,
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT,
  DIAGNOSTICS_REQUEST_CREATED_EVENT,
  DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT,
  createDiagnosticsModule,
  type DiagnosticsAngiographyRecordedPayload,
  type DiagnosticsPort,
  type DiagnosticsReportAcknowledgedPayload,
  type DiagnosticsRequestCreatedPayload,
  type DiagnosticsRequestStatusChangedPayload,
} from '../src/modules/diagnostics/index.ts'
import {
  HospitalPackService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import {
  IdentityService,
  createIdentityModule,
} from '../src/modules/identity/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
} from '../src/composition/billing-context-adapter.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import {
  acuteBronchitis,
  caseBundle,
  createImagingRuntime,
  generateCase,
  lungCancer,
  mutation,
  prepareImaging,
  signIn,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import {
  breastCaseBundle,
  breastLesionExcision,
  lumpectomy,
  preparePathology,
  receptorPositive,
} from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import {
  createPciPaymentDrgFixture,
  parsePciResponse,
  preparePciPaymentDrgFixture,
} from './fixtures/pci-payment-drg.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function createStubDiagnosticsPort(): {
  readonly port: DiagnosticsPort
  readonly attachedCount: () => number
  readonly detachedCount: () => number
} {
  let attached = 0
  let detached = 0
  const unsupported = () => {
    throw new Error('Stub DiagnosticsPort method not implemented for standalone boot test')
  }
  const port: DiagnosticsPort = {
    attachEventBus: () => {
      attached += 1
    },
    detachEventBus: () => {
      detached += 1
    },
    assertDoctorCaseAccessible: unsupported,
    openRequestStatuses: unsupported,
    registerOutpatientRequestContext: unsupported,
    firstUnacknowledgedRequestKind: unsupported,
    pendingInvestigationDraftTarget: unsupported,
    listRequestTimingsByIds: unsupported,
    outpatientLaboratoryCatalogItems: unsupported,
    laboratoryState: unsupported,
    lisOrderSummary: unsupported,
    completedCaseLaboratoryRequests: unsupported,
    applySaveLaboratoryRequestDraft: unsupported,
    applyDeleteLaboratoryRequestDraft: unsupported,
    applyIssueLaboratoryRequest: unsupported,
    caseLaboratoryCatalog: unsupported,
    saveLaboratoryRequestDraft: unsupported,
    deleteLaboratoryRequestDraft: unsupported,
    issueLaboratoryRequest: unsupported,
    cancelLaboratoryRequest: unsupported,
    retryLaboratoryResultGeneration: unsupported,
    acknowledgeLaboratoryReport: unsupported,
    correctLaboratoryReport: unsupported,
    issueLaboratoryOrder: unsupported,
    examinationServiceCatalog: unsupported,
    examinationState: unsupported,
    saveExaminationDraft: unsupported,
    deleteExaminationDraft: unsupported,
    issueExaminationRequest: unsupported,
    cancelExaminationRequest: unsupported,
    retryExaminationRequest: unsupported,
    acknowledgeExaminationReport: unsupported,
    imagingServiceCatalog: unsupported,
    imagingServiceCatalogWithReadyCodes: unsupported,
    imagingState: unsupported,
    saveImagingDraft: unsupported,
    deleteImagingDraft: unsupported,
    issueImagingRequest: unsupported,
    applySaveImagingDraft: unsupported,
    applyDeleteImagingDraft: unsupported,
    applyIssueImagingRequest: unsupported,
    cancelImagingRequest: unsupported,
    retryImagingRequest: unsupported,
    acknowledgeImagingReport: unsupported,
    correctImagingReport: unsupported,
    describeStudy: unsupported,
    readStudyBlock: unsupported,
    describeImagingAsset: unsupported,
    readImagingAssetBlock: unsupported,
    pathologyServiceCatalog: unsupported,
    pathologyServiceCatalogWithOffering: unsupported,
    pathologyState: unsupported,
    savePathologyDraft: unsupported,
    deletePathologyDraft: unsupported,
    issuePathologyRequest: unsupported,
    applySavePathologyDraft: unsupported,
    applyDeletePathologyDraft: unsupported,
    applyIssuePathologyRequest: unsupported,
    cancelPathologyRequest: unsupported,
    retryPathologyRequest: unsupported,
    acknowledgePathologyReport: unsupported,
    correctPathologyReport: unsupported,
    readStudyTile: unsupported,
    describePathologyAsset: unsupported,
    readPathologyAssetTile: unsupported,
    inpatientInvestigationCatalog: unsupported,
    inpatientInvestigationCatalogSync: unsupported,
    readInpatientInvestigations: unsupported,
    readInpatientInvestigationSnapshot: unsupported,
    issueInpatientInvestigation: unsupported,
    actionInpatientInvestigation: unsupported,
    acknowledgeInpatientInvestigation: unsupported,
    listInpatientAngiographyReports: unsupported,
    processInpatientAngiographyEvent: unsupported,
    readInpatientAngiographyReports: unsupported,
    registerInpatientRequestContext: unsupported,
    hasUnsentInpatientInvestigations: unsupported,
    assertNoPendingInpatientInvestigations: unsupported,
    readInpatientRecordLaboratorySources: unsupported,
    scheduleInpatientAngiography: unsupported,
    listSupersededDiagnosticReportIds: unsupported,
    listAngiographyReportIdsByAdmission: unsupported,
    acceptLaboratoryRequest: unsupported,
    startLaboratoryRequest: unsupported,
    reportLaboratoryRequest: unsupported,
    failLaboratoryResultGeneration: unsupported,
    processLisOrder: unsupported,
    acceptExaminationRequest: unsupported,
    startExaminationRequest: unsupported,
    reportExaminationRequest: unsupported,
    failExaminationRequest: unsupported,
    acceptImagingRequest: unsupported,
    startImagingRequest: unsupported,
    reportImagingRequest: unsupported,
    failImagingRequest: unsupported,
    acceptPathologyRequest: unsupported,
    startPathologyRequest: unsupported,
    reportPathologyRequest: unsupported,
    failPathologyRequest: unsupported,
  }
  return {
    port,
    attachedCount: () => attached,
    detachedCount: () => detached,
  }
}

function extractSqlTableIdentifiers(source: string): string[] {
  const tables = new Set<string>()
  const pattern = /\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z][a-z0-9_]*)\b/gi
  for (const match of source.matchAll(pattern)) {
    const candidate = match[1]?.toLowerCase()
    if (candidate !== undefined) tables.add(candidate)
  }
  return [...tables].toSorted()
}

describe('M3.3 L2 Diagnostics (modules/diagnostics) vertical module', () => {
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

  it('enforces pure domain/, strict 19-table SQL ownership, same-layer billing/ports.ts, zero reverse imports, and L3 resolver separation', () => {
    const diagnosticsDir = resolve(SERVER_SRC_DIR, 'modules/diagnostics')
    const files = globSync('**/*.ts', { cwd: diagnosticsDir }).map(rel => rel.replaceAll('\\', '/')).toSorted()

    expect(files).toEqual(expect.arrayContaining([
      'application/clinical-request-context.ts',
      'application/clinical-request-kernel.ts',
      'application/diagnostics-events.ts',
      'application/diagnostics-service.ts',
      'application/examination-request-service.ts',
      'application/imaging-request-service.ts',
      'application/imaging-study-reader.ts',
      'application/inpatient-angiography.ts',
      'application/inpatient-investigations.ts',
      'application/outpatient-laboratory-service.ts',
      'application/pathology-request-service.ts',
      'application/pathology-slide-reader.ts',
      'domain/inpatient-laboratory-category.ts',
      'domain/laboratory-adult-reference.ts',
      'domain/request-policies.ts',
      'http/routes.ts',
      'index.ts',
      'infra/diagnostics-repository.ts',
      'module.ts',
      'ports.ts',
    ]))

    // L3 simulation resolvers must stay outside modules/diagnostics/ for M4
    const l3ResolverNames = [
      'investigation-service.ts',
      'examination-result-resolver.ts',
      'imaging-preparation.ts',
      'imaging-result-resolver.ts',
      'pathology-preparation.ts',
      'pathology-result-resolver.ts',
    ]
    for (const resolver of l3ResolverNames) {
      expect(files.some(file => file.endsWith(`/${resolver}`) || file === resolver)).toBe(false)
    }

    const ownedTables = getTablesByOwner('diagnostics')
    expect(ownedTables).toHaveLength(19)
    const ownedTableSet = new Set(ownedTables)

    for (const rel of files) {
      const source = readFileSync(resolve(diagnosticsDir, rel), 'utf8')

      // Never import from legacy src/application/ or peer/forbidden modules
      expect(source, `modules/diagnostics/${rel} must never import legacy src/application/`).not.toMatch(
        /\.\.\/\.\.\/application\//,
      )
      expect(source, `modules/diagnostics/${rel} must never import outpatient/inpatient/pharmacy/drg-cn/cds`).not.toMatch(
        /from\s+['"](?:\.\.\/)+(?:outpatient|inpatient|pharmacy|drg-cn|cds)(?:\/|$)/,
      )
      // Same-layer L2 -> L2 imports from billing must ONLY target ports.ts
      expect(source, `modules/diagnostics/${rel} must only import billing via ports.ts`).not.toMatch(
        /from\s+['"](?:\.\.\/)+billing\/(?!ports\.ts)/,
      )

      if (rel.startsWith('domain/')) {
        expect(source, `modules/diagnostics/${rel} must be pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `modules/diagnostics/${rel} must not import sqlite infrastructure`).not.toMatch(
          /infrastructure\/sqlite\//,
        )
        expect(source, `modules/diagnostics/${rel} must not access process.env`).not.toMatch(/\bprocess\.env\b/)
      }

      if (!rel.startsWith('infra/')) {
        expect(source, `SQL queries only allowed in infra/: modules/diagnostics/${rel}`).not.toMatch(
          /\.driver\.(?:prepare|exec)\s*\(/,
        )
      } else {
        const referencedTables = extractSqlTableIdentifiers(source)
        expect(referencedTables.length).toBeGreaterThan(0)
        for (const table of referencedTables) {
          expect(
            ownedTableSet.has(table),
            `modules/diagnostics/${rel} referenced table "${table}" owned by "${getTableOwnership(table) ?? 'unknown'}"`,
          ).toBe(true)
        }
      }
    }

    const catalogEntry = CANONICAL_MODULE_CATALOG.find(item => item.id === 'diagnostics')
    expect(catalogEntry).toMatchObject({
      id: 'diagnostics',
      layer: 2,
      tier: 'domain',
      dependsOn: ['identity', 'hospital-catalog', 'billing'],
      implementedInModuleHost: true,
    })
  })

  it('enforces ModuleHost dependency rules (identity, hospital-catalog, billing), registers ports & 4 domain events, and detaches cleanly on shutdown', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-diagnostics-standalone-'))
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
      workspaceName: 'Diagnostics 独立装配空间',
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
    const hospitalPackService = new HospitalPackService({
      referenceProvider: new SqliteReferenceProvider(),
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
    const outpatientInvestigationBilling = new OutpatientInvestigationBilling({
      repository: billingRepository,
      outpatientContext,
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
      investigationBilling: outpatientInvestigationBilling,
      now: () => new Date('2026-08-24T09:00:00+08:00'),
      virtualTime: () => '2026-08-24T09:00:00+08:00',
      tokenSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    const billing = new BillingService({
      billingRepository,
      insurance,
      outpatientInvestigationBilling,
      outpatientRefunds,
    })

    const stub = createStubDiagnosticsPort()

    // 1. Missing identity
    await expect(ModuleHost.boot({
      modules: [
        createHospitalCatalogModule({ hospitalPackService }),
        createBillingModule({ billing }),
        createDiagnosticsModule({ diagnostics: stub.port }),
      ],
      enabledModules: ['hospital-catalog', 'billing', 'diagnostics'],
    })).rejects.toThrow(ModuleGraphError)

    // 2. Missing hospital-catalog
    await expect(ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createBillingModule({ billing }),
        createDiagnosticsModule({ diagnostics: stub.port }),
      ],
      enabledModules: ['identity', 'billing', 'diagnostics'],
    })).rejects.toThrow(ModuleGraphError)

    // 3. Missing billing
    await expect(ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService }),
        createDiagnosticsModule({ diagnostics: stub.port }),
      ],
      enabledModules: ['identity', 'hospital-catalog', 'diagnostics'],
    })).rejects.toThrow(ModuleGraphError)

    // 4. Boots cleanly with identity + hospital-catalog + billing + diagnostics
    const host = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService }),
        createBillingModule({ billing }),
        createDiagnosticsModule({ diagnostics: stub.port }),
      ],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'diagnostics'],
    })

    expect(host.bootedModules).toEqual(['identity', 'hospital-catalog', 'billing', 'diagnostics'])
    expect(host.ports.resolve(DIAGNOSTICS_PORT)).toBe(stub.port)
    expect(stub.attachedCount()).toBe(1)
    expect(stub.detachedCount()).toBe(0)

    const registeredKinds = new Set(host.events.registeredKinds())
    for (const descriptor of DIAGNOSTICS_DOMAIN_EVENTS) {
      expect(registeredKinds.has(descriptor.kind)).toBe(true)
    }

    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks.diagnostics).toMatchObject({
      ok: true,
      details: {
        ownedTableCount: 19,
        domainEventCount: 4,
      },
    })

    await host.shutdown()
    expect(stub.detachedCount()).toBe(1)
  })

  it('serves outpatient laboratory and functional examination HTTP routes via ModuleHost and emits commit-safe, idempotency-safe typed domain events', async () => {
    const baseBundle = caseBundle({
      gender: 'male',
      index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
      name: '诊断模块检验与功能检查患者',
    })
    const bundle = {
      ...baseBundle,
      entry: [
        ...baseBundle.entry.filter(entry => entry.resource.id !== 'prior-fact-0'),
        {
          fullUrl: 'urn:uuid:m3-diag-wbc-source',
          resource: {
            resourceType: 'Observation',
            id: 'm3-diag-wbc-source',
            status: 'final',
            code: { coding: [{ system: 'http://loinc.org', code: '6690-2', display: '白细胞计数' }] },
            subject: { reference: 'urn:uuid:patient' },
            encounter: { reference: 'urn:uuid:index-encounter' },
            effectiveDateTime: '2026-06-01T10:10:00+08:00',
            valueQuantity: { value: 7.5, unit: '10^9/L', system: 'http://unitsofmeasure.org', code: '10*9/L' },
          },
        },
      ],
    }

    const created = await createImagingRuntime([bundle], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    const { runtime } = created

    const createdEvents: DiagnosticsRequestCreatedPayload[] = []
    const statusEvents: DiagnosticsRequestStatusChangedPayload[] = []
    const acknowledgedEvents: DiagnosticsReportAcknowledgedPayload[] = []

    const unsubCreated = runtime.moduleHost.events.subscribe(
      DIAGNOSTICS_REQUEST_CREATED_EVENT,
      (event) => { createdEvents.push(event.payload) },
    )
    const unsubStatus = runtime.moduleHost.events.subscribe(
      DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT,
      (event) => { statusEvents.push(event.payload) },
    )
    const unsubAck = runtime.moduleHost.events.subscribe(
      DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT,
      (event) => { acknowledgedEvents.push(event.payload) },
    )
    closeCallbacks.push(() => {
      unsubCreated()
      unsubStatus()
      unsubAck()
    })

    const admin = await signIn(runtime)
    const actorContext = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: admin } })).json(),
    ).actor
    const concept = {
      id: 'loinc:synthetic:6690-2',
      system: 'http://loinc.org',
      code: '6690-2',
      display: '白细胞计数',
      version: '2.83',
      sourceLocator: 'synthetic:loinc:6690-2',
    }
    const labService = laboratoryServiceSnapshotSchema.parse({
      id: 'm3-synthetic-wbc',
      version: 1,
      serviceKind: 'laboratory',
      doctorOrderable: true,
      localCode: 'M3-WBC',
      nameZh: '合成白细胞计数',
      referenceConcept: concept,
      referenceReleaseId: 'synthetic-laboratory-release',
      componentServiceIds: [],
      executingDepartmentId: 'department-laboratory',
      allowedIndicationCodes: ['clinical-assessment'],
      specimen: { code: '119297000', display: '血液标本' },
      tatMinutes: 20,
      priceFen: 800,
      reportDefinition: {
        conclusionTemplate: '白细胞计数结果已完成。',
        results: [{
          referenceConcept: concept,
          valueType: 'quantity',
          referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
          unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
        }],
      },
    })
    runtime.database.driver.prepare(
      'INSERT INTO hospital_service_catalog(workspace_id,epoch,service_id,code,name_zh,name_en,version,active,config_json) VALUES(?,?,?,?,?,?,1,1,?)',
    ).run(
      actorContext.workspaceId,
      actorContext.epoch,
      labService.id,
      labService.localCode,
      labService.nameZh,
      labService.nameZh,
      JSON.stringify({
        laboratoryService: labService,
        billingUnit: { display: '项目' },
        availableScopes: ['outpatient', 'inpatient'],
        chargeDefinition: { id: 'm3-wbc-charge-def', currency: 'CNY', priceFen: 800 },
      }),
    )

    const sourceCase = await generateCase(runtime, admin)
    const visit = await startConsultation(runtime, admin, sourceCase)
    const prereq = await satisfyOutpatientOrderPrerequisites(runtime, visit.doctor, visit.outpatientCaseId)
    const expectedVersions = { [`Encounter/${visit.encounterId}`]: prereq.encounterVersion }

    // 1. CSRF rejection on laboratory draft without trusted Origin
    const csrfBlocked = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      {
        method: 'PUT',
        headers: {
          cookie: visit.doctor,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          origin: 'https://untrusted.example.invalid',
        },
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 0, catalogItemId: labService.id, indicationCode: 'clinical-assessment' },
        }),
      },
    )
    expect(csrfBlocked.status).toBe(403)

    // 2. Laboratory catalog, draft save -> delete -> re-save -> issue -> idempotent replay
    const labCatalogRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}/reference-catalogs/laboratory?query=M3-WBC`,
      { headers: { cookie: visit.doctor } },
    )
    expect(labCatalogRes.status).toBe(200)
    expect(await labCatalogRes.text()).toContain(labService.id)

    const draft1 = laboratoryRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions,
        input: { expectedDraftVersion: 0, catalogItemId: labService.id, indicationCode: 'clinical-assessment' },
      }, 'PUT'),
    )).json())
    const deleted = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions,
        input: { expectedDraftVersion: draft1.data.draftVersion },
      }, 'DELETE'),
    )
    expect(deleted.status).toBe(200)
    const deletedDraft = laboratoryRequestDraftResponseSchema.parse(await deleted.json())

    const draft2 = laboratoryRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions,
        input: {
          expectedDraftVersion: deletedDraft.data.draftVersion,
          catalogItemId: labService.id,
          indicationCode: 'clinical-assessment',
        },
      }, 'PUT'),
    )).json())

    // Trigger expected-version conflict before issue: must emit ZERO created events
    const badIssue = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: '999' },
        input: { expectedDraftVersion: draft2.data.draftVersion },
      }),
    )
    expect(badIssue.status).toBe(409)
    expect(createdEvents).toHaveLength(0)

    const issueKey = randomUUID()
    const issueInit = {
      ...mutation(visit.doctor, {
        expectedVersions,
        input: { expectedDraftVersion: draft2.data.draftVersion },
      }),
    }
    const issueHeaders = { ...issueInit.headers, 'idempotency-key': issueKey }
    const issuedRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      { ...issueInit, headers: issueHeaders },
    )
    expect(issuedRes.status, await issuedRes.clone().text()).toBe(200)
    const issuedLab = issueLaboratoryRequestResponseSchema.parse(await issuedRes.json()).data.request
    expect(createdEvents).toHaveLength(1)
    expect(createdEvents[0]).toMatchObject({
      requestId: issuedLab.id,
      caseId: visit.outpatientCaseId,
      encounterId: visit.encounterId,
      kind: 'laboratory',
      scope: 'outpatient',
      catalogItemId: labService.id,
    })

    // Replay same idempotency key: must NOT emit a duplicate event
    const replayRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      { ...issueInit, headers: issueHeaders },
    )
    expect(replayRes.status).toBe(200)
    expect(createdEvents).toHaveLength(1)

    // Pay & dispatch laboratory report -> status_changed events + report acknowledgement + admin correction
    await payOutpatientInvestigation(runtime, {
      caseId: visit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: issuedLab.billing!.chargeItemId,
    })
    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* publish laboratory report */ }

    const labStatusHistory = statusEvents
      .filter(event => event.requestId === issuedLab.id)
      .map(event => event.toStatus)
    expect(labStatusHistory).toContain('reported')

    const detailAfterLab = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const reportedLab = detailAfterLab.laboratoryRequests!.requests.find(item => item.id === issuedLab.id)!
    expect(reportedLab.status).toBe('reported')
    const labReport = reportedLab.report!

    const ackKey = randomUUID()
    const ackInit = mutation(visit.doctor, {
      expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
      input: { expectedRequestVersion: reportedLab.version },
    })
    const ackHeaders = { ...ackInit.headers, 'idempotency-key': ackKey }
    const ackRes = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      { ...ackInit, headers: ackHeaders },
    )
    expect(ackRes.status, await ackRes.clone().text()).toBe(200)
    const ackBody = acknowledgeLaboratoryReportResponseSchema.parse(await ackRes.json())
    expect(acknowledgedEvents).toHaveLength(1)
    expect(acknowledgedEvents[0]).toMatchObject({
      requestId: reportedLab.id,
      kind: 'laboratory',
      diagnosticReportId: labReport.diagnosticReportId,
    })

    // Idempotent replay of acknowledgement must not duplicate event
    const ackReplay = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      { ...ackInit, headers: ackHeaders },
    )
    expect(ackReplay.status).toBe(200)
    expect(acknowledgedEvents).toHaveLength(1)

    // Admin report correction (executes directly under administrator role)
    const statusCountBeforeCorrection = statusEvents.length
    const correctRes = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/${labReport.diagnosticReportId}/actions/correct`,
      mutation(admin, {
        expectedVersions: {
          [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion,
        },
        input: {
          conclusion: '复核后白细胞计数正常。',
          expectedRequestVersion: ackBody.data.requestVersion,
          reason: '实验室复核更正',
          results: [{ code: '6690-2', value: 7.4 }],
        },
      }),
    )
    expect(correctRes.status, await correctRes.clone().text()).toBe(200)
    expect(statusEvents.length).toBeGreaterThan(statusCountBeforeCorrection)
    expect(statusEvents.at(-1)).toMatchObject({
      requestId: reportedLab.id,
      kind: 'laboratory',
      toStatus: 'reported',
    })

    // 3. Functional examination: services -> draft -> delete -> re-save -> issue -> dispatch -> acknowledge
    const examCatalogRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}/examination-services`,
      { headers: { cookie: visit.doctor } },
    )
    expect(examCatalogRes.status).toBe(200)
    const examCatalog = caseExaminationServiceCatalogSchema.parse(await examCatalogRes.json())
    expect(examCatalog.items.map(item => item.service.examCode)).toEqual(['ecg-12-lead', 'tte'])

    const currentDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const currentEncVersion = { [`Encounter/${visit.encounterId}`]: currentDetail.encounter.versionId }

    const examDraft1 = examinationRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: currentEncVersion,
        input: { expectedDraftVersion: 0, serviceId: 'examination-ecg-12-lead', indication: '心悸评估' },
      }, 'PUT'),
    )).json())
    const examDeletedRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: currentEncVersion,
        input: { expectedDraftVersion: examDraft1.data.draftVersion },
      }, 'DELETE'),
    )
    expect(examDeletedRes.status).toBe(200)
    const examDeleted = examinationRequestDraftResponseSchema.parse(await examDeletedRes.json())

    const examDraft2 = examinationRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: currentEncVersion,
        input: {
          expectedDraftVersion: examDeleted.data.draftVersion,
          serviceId: 'examination-ecg-12-lead',
          indication: '心悸复查评估',
        },
      }, 'PUT'),
    )).json())
    const examIssuedRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: currentEncVersion,
        input: { expectedDraftVersion: examDraft2.data.draftVersion },
      }),
    )
    expect(examIssuedRes.status, await examIssuedRes.clone().text()).toBe(200)
    const issuedExam = issueExaminationRequestResponseSchema.parse(await examIssuedRes.json()).data.request
    expect(createdEvents.some(event => event.requestId === issuedExam.id && event.kind === 'examination')).toBe(true)

    await payOutpatientInvestigation(runtime, {
      caseId: visit.outpatientCaseId,
      category: 'examination',
      chargeItemId: issuedExam.billing!.chargeItemId,
    })
    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* publish examination report */ }

    const detailAfterExam = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const reportedExam = detailAfterExam.examinationRequests!.requests.find(item => item.id === issuedExam.id)!
    expect(reportedExam.status).toBe('reported')
    const examAckRes = await runtime.app.request(
      `/api/his/v1/examination-requests/${reportedExam.id}/reports/${reportedExam.report!.diagnosticReportId}/actions/acknowledge`,
      mutation(visit.doctor, {
        expectedVersions: {
          [`DiagnosticReport/${reportedExam.report!.diagnosticReportId}`]: reportedExam.report!.diagnosticReportVersion,
        },
        input: { expectedRequestVersion: reportedExam.version },
      }),
    )
    expect(examAckRes.status, await examAckRes.clone().text()).toBe(200)
    acknowledgeExaminationReportResponseSchema.parse(await examAckRes.json())
    expect(acknowledgedEvents.some(event => event.requestId === reportedExam.id && event.kind === 'examination')).toBe(true)
  })

  it('serves imaging (request + study/pixel-block binary + admin preview) and pathology (request + slide/tile binary + admin preview) routes via ModuleHost', async () => {
    // 1. Imaging request + study reader + binary pixel block + admin preview
    const massCt = 'synthetic-m3-mass-ct'
    const massRadiograph = 'synthetic-m3-mass-radiograph'
    const imgCreated = await createImagingRuntime([caseBundle({
      gender: 'male',
      index: [{ ...lungCancer, resourceType: 'Condition' }],
      name: '诊断模块放射患者',
    })], { persona: true })
    temporaryDirectories.push(imgCreated.directory)
    runtimes.push(imgCreated.runtime)

    const imgEvents: string[] = []
    const unsubImg = imgCreated.runtime.moduleHost.events.subscribe(
      DIAGNOSTICS_REQUEST_CREATED_EVENT,
      (event) => { imgEvents.push(`${event.payload.kind}:${event.payload.requestId}`) },
    )
    closeCallbacks.push(unsubImg)

    await installSyntheticImagingAssets({
      assetDirectory: imgCreated.assetDirectory,
      assets: [
        { assetId: massCt, examCode: 'chest-ct-plain' },
        { assetId: massRadiograph, examCode: 'chest-radiograph' },
      ],
      catalogDirectory: imgCreated.catalogDirectory,
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [40, 79],
          assets: { 'chest-ct-plain': massCt, 'chest-radiograph': massRadiograph },
          conditionCodes: [lungCancer.code],
          finding: 'positive',
          id: 'lung-mass-male',
          label: '肺部单发肿块（成年男性）',
          sex: 'male',
        }],
        ruleVersion: 1,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })

    const imgAdmin = await signIn(imgCreated.runtime)
    // Admin imaging asset preview routes
    const adminAssetStudy = await imgCreated.runtime.app.request(
      `/api/sim/v1/admin/imaging-assets/${massCt}`,
      { headers: { cookie: imgAdmin } },
    )
    expect(adminAssetStudy.status).toBe(200)
    expect(adminAssetStudy.headers.get('cache-control')).toBe('no-store')
    const adminAssetBlock = await imgCreated.runtime.app.request(
      `/api/sim/v1/admin/imaging-assets/${massCt}/series/0/frames/0/blocks/0`,
      { headers: { cookie: imgAdmin } },
    )
    expect(adminAssetBlock.status).toBe(200)
    expect(adminAssetBlock.headers.get('content-type')).toBe('application/octet-stream')
    expect(adminAssetBlock.headers.get('cache-control')).toBe('no-store')
    expect((await adminAssetBlock.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const imgCaseId = await generateCase(imgCreated.runtime, imgAdmin)
    await prepareImaging(imgCreated.runtime, imgAdmin, [imgCaseId])
    const imgVisit = await startConsultation(imgCreated.runtime, imgAdmin, imgCaseId)
    const imgServices = caseImagingServiceCatalogSchema.parse(await (await imgCreated.runtime.app.request(
      `/api/his/v1/doctor/cases/${imgVisit.outpatientCaseId}/imaging-services`,
      { headers: { cookie: imgVisit.doctor } },
    )).json())
    expect(imgServices.items.length).toBeGreaterThan(0)

    const imgPrereq = await satisfyOutpatientOrderPrerequisites(
      imgCreated.runtime,
      imgVisit.doctor,
      imgVisit.outpatientCaseId,
    )
    const imgEncVersions = { [`Encounter/${imgVisit.encounterId}`]: imgPrereq.encounterVersion }
    const imgDraft = imagingRequestDraftResponseSchema.parse(await (await imgCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/draft`,
      mutation(imgVisit.doctor, {
        expectedVersions: imgEncVersions,
        input: { expectedDraftVersion: 0, indication: '咳嗽两周', serviceId: 'imaging-chest-ct-plain' },
      }, 'PUT'),
    )).json()).data
    const issuedImg = issueImagingRequestResponseSchema.parse(await (await imgCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/actions/issue`,
      mutation(imgVisit.doctor, {
        expectedVersions: imgEncVersions,
        input: { expectedDraftVersion: imgDraft.draftVersion },
      }),
    )).json()).data.request
    expect(imgEvents).toContain(`imaging:${issuedImg.id}`)

    await payOutpatientInvestigation(imgCreated.runtime, {
      caseId: imgVisit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: issuedImg.billing!.chargeItemId,
    })
    while (await imgCreated.runtime.dispatcher.dispatchOnce() !== undefined) { /* publish imaging report */ }

    const imgDetail = doctorCaseDetailSchema.parse(await (await imgCreated.runtime.app.request(
      `/api/his/v1/doctor/cases/${imgVisit.outpatientCaseId}`,
      { headers: { cookie: imgVisit.doctor } },
    )).json())
    const reportedImg = imgDetail.imagingRequests!.requests[0]!
    const ctStudyId = reportedImg.report!.studyId
    const ctStudyRes = await imgCreated.runtime.app.request(
      `/api/his/v1/imaging-studies/${ctStudyId}`,
      { headers: { cookie: imgVisit.doctor } },
    )
    expect(ctStudyRes.status).toBe(200)
    expect(ctStudyRes.headers.get('cache-control')).toBe('private, no-store')
    imagingStudyViewSchema.parse(await ctStudyRes.json())

    const ctBlockRes = await imgCreated.runtime.app.request(
      `/api/his/v1/imaging-studies/${ctStudyId}/series/0/frames/0/blocks/0`,
      { headers: { cookie: imgVisit.doctor } },
    )
    expect(ctBlockRes.status).toBe(200)
    expect(ctBlockRes.headers.get('content-type')).toBe('application/octet-stream')
    expect(ctBlockRes.headers.get('cache-control')).toBe('private, no-store')
    expect((await ctBlockRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const imgAckRes = await imgCreated.runtime.app.request(
      `/api/his/v1/imaging-requests/${reportedImg.id}/reports/${reportedImg.report!.diagnosticReportId}/actions/acknowledge`,
      mutation(imgVisit.doctor, {
        expectedVersions: {
          [`DiagnosticReport/${reportedImg.report!.diagnosticReportId}`]: reportedImg.report!.diagnosticReportVersion,
        },
        input: { expectedRequestVersion: reportedImg.version },
      }),
    )
    expect(imgAckRes.status, await imgAckRes.clone().text()).toBe(200)
    acknowledgeImagingReportResponseSchema.parse(await imgAckRes.json())

    // 2. Pathology request + slide reader fallback on /imaging-studies/:studyId + tile binary + admin preview
    const slideAssetId = 'synthetic-m3-slide-luminal'
    const pathCreated = await createImagingRuntime([breastCaseBundle({
      name: '诊断模块病理患者',
      procedures: [lumpectomy, breastLesionExcision],
      er: receptorPositive,
    })], { persona: true })
    temporaryDirectories.push(pathCreated.directory)
    runtimes.push(pathCreated.runtime)

    const pathEvents: string[] = []
    const unsubPath = pathCreated.runtime.moduleHost.events.subscribe(
      DIAGNOSTICS_REQUEST_CREATED_EVENT,
      (event) => { pathEvents.push(`${event.payload.kind}:${event.payload.requestId}`) },
    )
    closeCallbacks.push(unsubPath)

    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: slideAssetId }],
    })

    const pathAdmin = await signIn(pathCreated.runtime)
    const adminSlideStudy = await pathCreated.runtime.app.request(
      `/api/sim/v1/admin/pathology-assets/${slideAssetId}`,
      { headers: { cookie: pathAdmin } },
    )
    expect(adminSlideStudy.status).toBe(200)
    expect(adminSlideStudy.headers.get('cache-control')).toBe('no-store')
    const adminSlideTile = await pathCreated.runtime.app.request(
      `/api/sim/v1/admin/pathology-assets/${slideAssetId}/series/0/levels/0/tiles/0/0`,
      { headers: { cookie: pathAdmin } },
    )
    expect(adminSlideTile.status).toBe(200)
    expect(adminSlideTile.headers.get('content-type')).toBe('application/octet-stream')
    expect(adminSlideTile.headers.get('cache-control')).toBe('no-store')
    expect((await adminSlideTile.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const pathCaseId = await generateCase(pathCreated.runtime, pathAdmin)
    await preparePathology(pathCreated.runtime, pathAdmin, [pathCaseId])
    const pathVisit = await startConsultation(pathCreated.runtime, pathAdmin, pathCaseId)
    const pathGate = await satisfyOutpatientOrderPrerequisites(
      pathCreated.runtime,
      pathVisit.doctor,
      pathVisit.outpatientCaseId,
    )
    while (await pathCreated.runtime.dispatcher.dispatchOnce() !== undefined) { /* flush */ }

    const pathServices = casePathologyServiceCatalogSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/doctor/cases/${pathVisit.outpatientCaseId}/pathology-services`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())
    expect(pathServices.items.length).toBeGreaterThan(0)

    const pathEncVersions = { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion }
    const pathDraft = pathologyRequestDraftResponseSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/draft`,
      mutation(pathVisit.doctor, {
        expectedVersions: pathEncVersions,
        input: {
          expectedDraftVersion: 0,
          purpose: '切片病理复核',
          serviceId: 'pathology-breast-slide-consultation',
          sourceProcedureReference: 'urn:uuid:procedure-0',
        },
      }, 'PUT'),
    )).json()).data
    const issuedPath = issuePathologyRequestResponseSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/actions/issue`,
      mutation(pathVisit.doctor, {
        expectedVersions: pathEncVersions,
        input: { expectedDraftVersion: pathDraft.draftVersion },
      }),
    )).json()).data.request
    expect(pathEvents).toContain(`pathology:${issuedPath.id}`)

    await payOutpatientInvestigation(pathCreated.runtime, {
      caseId: pathVisit.outpatientCaseId,
      category: 'pathology',
      chargeItemId: issuedPath.billing!.chargeItemId,
    })
    while (await pathCreated.runtime.dispatcher.dispatchOnce() !== undefined) { /* publish pathology report */ }

    const pathDetail = doctorCaseDetailSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/doctor/cases/${pathVisit.outpatientCaseId}`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())
    const reportedPath = pathDetail.pathologyRequests!.requests[0]!
    const slideStudyId = reportedPath.report!.studyId

    // Shared /imaging-studies/:studyId route resolves pathology study via fallback
    const slideStudyRes = await pathCreated.runtime.app.request(
      `/api/his/v1/imaging-studies/${slideStudyId}`,
      { headers: { cookie: pathVisit.doctor } },
    )
    expect(slideStudyRes.status).toBe(200)
    expect(slideStudyRes.headers.get('cache-control')).toBe('private, no-store')
    const slideStudy = imagingStudyViewSchema.parse(await slideStudyRes.json())
    expect(slideStudy.series[0]?.kind).toBe('tiled-pyramid')

    const slideTileRes = await pathCreated.runtime.app.request(
      `/api/his/v1/imaging-studies/${slideStudyId}/series/0/levels/0/tiles/0/0`,
      { headers: { cookie: pathVisit.doctor } },
    )
    expect(slideTileRes.status).toBe(200)
    expect(slideTileRes.headers.get('content-type')).toBe('application/octet-stream')
    expect(slideTileRes.headers.get('cache-control')).toBe('private, no-store')
    expect((await slideTileRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const pathAckRes = await pathCreated.runtime.app.request(
      `/api/his/v1/pathology-requests/${reportedPath.id}/reports/${reportedPath.report!.diagnosticReportId}/actions/acknowledge`,
      mutation(pathVisit.doctor, {
        expectedVersions: {
          [`DiagnosticReport/${reportedPath.report!.diagnosticReportId}`]: reportedPath.report!.diagnosticReportVersion,
        },
        input: { expectedRequestVersion: reportedPath.version },
      }),
    )
    expect(pathAckRes.status, await pathAckRes.clone().text()).toBe(200)
    acknowledgePathologyReportResponseSchema.parse(await pathAckRes.json())
  })

  it('serves inpatient investigations and coronary angiography HTTP routes via ModuleHost with typed domain events', async () => {
    // 1. Inpatient investigations: issue -> send -> report -> acknowledge + issue -> cancel
    const base = caseBundle({
      gender: 'male',
      index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
      name: '诊断模块住院检查患者',
    })
    const created = await createImagingRuntime([{
      ...base,
      entry: [
        ...base.entry,
        {
          fullUrl: 'urn:uuid:m3-ip-wbc',
          resource: {
            resourceType: 'Observation',
            id: 'm3-ip-wbc',
            status: 'final',
            code: { coding: [{ system: 'http://loinc.org', code: '6690-2', display: '白细胞计数' }] },
            subject: { reference: 'urn:uuid:patient' },
            encounter: { reference: 'urn:uuid:index-encounter' },
            effectiveDateTime: '2026-06-01T10:10:00+08:00',
            valueQuantity: { value: 7.2, unit: '10^9/L', system: 'http://unitsofmeasure.org', code: '10*9/L' },
          },
        },
      ],
    }], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    const { runtime } = created

    const ipCreated: DiagnosticsRequestCreatedPayload[] = []
    const ipStatus: DiagnosticsRequestStatusChangedPayload[] = []
    const ipAck: DiagnosticsReportAcknowledgedPayload[] = []
    closeCallbacks.push(
      runtime.moduleHost.events.subscribe(DIAGNOSTICS_REQUEST_CREATED_EVENT, e => { ipCreated.push(e.payload) }),
      runtime.moduleHost.events.subscribe(DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT, e => { ipStatus.push(e.payload) }),
      runtime.moduleHost.events.subscribe(DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT, e => { ipAck.push(e.payload) }),
    )

    const admin = await signIn(runtime)
    const context = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: admin } })).json(),
    ).actor
    const concept = {
      id: 'loinc:synthetic:6690-2',
      system: 'http://loinc.org',
      code: '6690-2',
      display: '白细胞计数',
      version: '2.83',
      sourceLocator: 'synthetic:loinc:6690-2',
    }
    const ipLab = laboratoryServiceSnapshotSchema.parse({
      id: 'm3-ip-wbc-service',
      version: 1,
      serviceKind: 'laboratory',
      doctorOrderable: true,
      localCode: 'M3-IP-WBC',
      nameZh: '住院白细胞计数',
      referenceConcept: concept,
      referenceReleaseId: 'synthetic-laboratory-release',
      componentServiceIds: [],
      executingDepartmentId: 'department-laboratory',
      allowedIndicationCodes: ['clinical-assessment'],
      specimen: { code: '119297000', display: '血液标本' },
      tatMinutes: 20,
      priceFen: 800,
      reportDefinition: {
        conclusionTemplate: '住院白细胞计数完成。',
        results: [{
          referenceConcept: concept,
          valueType: 'quantity',
          referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
          unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
        }],
      },
    })
    runtime.database.driver.prepare(
      'INSERT INTO hospital_service_catalog(workspace_id,epoch,service_id,code,name_zh,name_en,version,active,config_json) VALUES(?,?,?,?,?,?,1,1,?)',
    ).run(
      context.workspaceId,
      context.epoch,
      ipLab.id,
      ipLab.localCode,
      ipLab.nameZh,
      ipLab.nameZh,
      JSON.stringify({
        laboratoryService: ipLab,
        billingUnit: { display: '项目' },
        availableScopes: ['outpatient', 'inpatient'],
        chargeDefinition: { id: 'm3-ip-wbc-charge', currency: 'CNY', priceFen: 800 },
      }),
    )

    const sourceCase = await generateCase(runtime, admin)
    const visit = await startConsultation(runtime, admin, sourceCase)
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const doctor = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local')
    const nurse = await signIn(runtime, 'ward-nurse@demo.clinmesh.local')
    const ipReq = (cookie: string, path: string, input?: unknown) => runtime.app.request(
      path,
      input === undefined
        ? { headers: { cookie } }
        : mutation(cookie, { input }),
    )

    const patient = fhirResourceSchema.parse(
      await (await ipReq(registrar, `/fhir/R5/Patient/${visit.patientId}`)).json(),
    )
    const regRes = await ipReq(registrar, '/api/his/v1/inpatient/admissions', {
      expectedEpoch: 'epoch-1',
      patientId: patient.id,
      patientVersion: patient.meta!.versionId,
      admissionRoute: 'direct',
      wardId: 'ward-general',
      depositFen: 100000,
    })
    expect(regRes.status).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await regRes.json()).data.admission
    const admPath = `/api/his/v1/inpatient/admissions/${registered.id}`
    const admission = inpatientCommandResponseSchema.parse(
      await (await ipReq(nurse, `${admPath}/receive`, {
        encounterVersion: registered.versionId,
        bedId: 'bed-general-1',
      })).json(),
    ).data.admission

    // Read inpatient investigations & issue first laboratory investigation
    const initial = inpatientInvestigationsSchema.parse(
      await (await ipReq(doctor, `${admPath}/investigations`)).json(),
    )
    expect(initial.laboratoryRequests).toHaveLength(0)

    const issueRes = await ipReq(doctor, `${admPath}/investigations/issue`, {
      encounterVersion: admission.versionId,
      catalogVersion: 1,
      selection: { kind: 'laboratory', catalogItemId: ipLab.id, indicationCode: 'clinical-assessment' },
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issuedState = inpatientInvestigationResponseSchema.parse(await issueRes.json()).data
    const req1 = issuedState.laboratoryRequests[0]!
    expect(ipCreated.some(event =>
      event.requestId === req1.id && event.scope === 'inpatient' && event.kind === 'laboratory',
    )).toBe(true)

    // Send -> dispatch -> acknowledge
    const sendRes = await ipReq(nurse, `${admPath}/investigations/send`, {
      requestId: req1.id,
      expectedRequestVersion: req1.version,
      serviceRequestVersion: req1.serviceRequestVersion,
      taskVersion: req1.taskVersion,
    })
    expect(sendRes.status, await sendRes.clone().text()).toBe(200)
    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* publish inpatient lab report */ }

    const afterReport = inpatientInvestigationsSchema.parse(
      await (await ipReq(doctor, `${admPath}/investigations`)).json(),
    )
    const reportedReq1 = afterReport.laboratoryRequests.find(item => item.id === req1.id)!
    expect(reportedReq1.status).toBe('reported')
    expect(ipStatus.some(event => event.requestId === req1.id && event.toStatus === 'reported')).toBe(true)

    const ackRes = await ipReq(doctor, `${admPath}/investigations/acknowledge`, {
      requestId: reportedReq1.id,
      expectedRequestVersion: reportedReq1.version,
      serviceRequestVersion: reportedReq1.serviceRequestVersion,
      taskVersion: reportedReq1.taskVersion,
      diagnosticReportId: reportedReq1.report!.diagnosticReportId,
      diagnosticReportVersion: reportedReq1.report!.diagnosticReportVersion,
    })
    expect(ackRes.status, await ackRes.clone().text()).toBe(200)
    expect(ipAck.some(event => event.requestId === reportedReq1.id)).toBe(true)

    // Issue second investigation & cancel it
    const issue2Res = await ipReq(doctor, `${admPath}/investigations/issue`, {
      encounterVersion: admission.versionId,
      catalogVersion: 1,
      selection: { kind: 'laboratory', catalogItemId: ipLab.id, indicationCode: 'clinical-assessment' },
    })
    expect(issue2Res.status).toBe(200)
    const req2 = inpatientInvestigationResponseSchema.parse(await issue2Res.json())
      .data.laboratoryRequests.find(item => item.id !== req1.id)!
    const cancelRes = await ipReq(doctor, `${admPath}/investigations/cancel`, {
      requestId: req2.id,
      expectedRequestVersion: req2.version,
      serviceRequestVersion: req2.serviceRequestVersion,
      taskVersion: req2.taskVersion,
    })
    expect(cancelRes.status, await cancelRes.clone().text()).toBe(200)
    expect(ipStatus.some(event => event.requestId === req2.id && event.toStatus === 'cancelled')).toBe(true)

    // 2. Inpatient coronary angiography: schedule + dispatch report + GET angiography-reports + domain event
    const preparedPci = await preparePciPaymentDrgFixture()
    temporaryDirectories.push(preparedPci.directory)
    const pciFixture = await createPciPaymentDrgFixture(preparedPci)
    closeCallbacks.push(() => pciFixture.runtime.close())

    const angioEvents: DiagnosticsAngiographyRecordedPayload[] = []
    closeCallbacks.push(
      pciFixture.runtime.moduleHost.events.subscribe(
        DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
        (event) => { angioEvents.push(event.payload) },
      ),
    )

    const stay = await pciFixture.preparePciAdmission([])
    const execution = await pciFixture.executeAngiography(stay)
    const dispatched = await pciFixture.runtime.dispatcher.dispatchOnce({ kinds: ['inpatient.angiography.report'] })
    expect(dispatched).toMatchObject({ status: 'completed' })

    const angioRes = await pciFixture.request('inpatient-doctor', `${stay.path}/angiography-reports`)
    expect(angioRes.status).toBe(200)
    const angioBody = inpatientAngiographyReportsSchema.parse(await angioRes.json())
    expect(angioBody.reports).toHaveLength(1)
    expect(angioBody.reports[0]).toMatchObject({
      procedureId: execution.id,
      status: 'final',
      targetSite: 'LAD 中段',
    })
    expect(angioEvents.some(event =>
      event.procedureId === execution.id
      && event.status === 'final'
      && event.reportId === angioBody.reports[0]!.id,
    )).toBe(true)

    // Unauthorized role rejected
    expect((await pciFixture.request('cashier', `${stay.path}/angiography-reports`)).status).toBe(403)
  })

  it('defers diagnostics.angiography.recorded via CommandTransaction.onCommit: emits zero events on rollback, one on commit, and zero duplicates on idempotent replay', async () => {
    const prepared = await preparePciPaymentDrgFixture()
    temporaryDirectories.push(prepared.directory)
    const pciFixture = await createPciPaymentDrgFixture(prepared)
    closeCallbacks.push(() => pciFixture.runtime.close())

    const angioEvents: DiagnosticsAngiographyRecordedPayload[] = []
    closeCallbacks.push(
      pciFixture.runtime.moduleHost.events.subscribe(
        DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
        (event) => { angioEvents.push(event.payload) },
      ),
    )

    const stay = await pciFixture.preparePciAdmission([])
    const procedure = stay.catalog.procedures.find(item => item.coding.code === '88.5500')!
    const admission = await pciFixture.read('inpatient-doctor', stay.path, inpatientDetailSchema)
    const requested = await parsePciResponse(
      inpatientSurgeryResponseSchema,
      await pciFixture.request('inpatient-doctor', `${stay.path}/surgeries/request`, {
        encounterVersion: admission.admission.versionId,
        surgeryType: 'elective',
        procedureId: procedure.id,
        catalogVersion: procedure.version,
        plannedFor: '2026-08-24T15:00:00+08:00',
        locationId: 'location-catheterization-lab',
        surgeonPractitionerId: 'practitioner-inpatient-doctor',
        anesthesiaMethod: 'local-infiltration',
        preopOrderPolicy: 'continue-active',
        reason: '验证造影事件提交安全性的合成冠脉造影',
      }),
    )
    const requestId = requested.data.requests.find(item => item.plannedProcedure.id === procedure.id)!.id
    const execInput = await pciFixture.pciExecutionInput({ ...stay, procedure, requestId, reservations: [] })
    const started = await parsePciResponse(
      inpatientSurgeryResponseSchema,
      await pciFixture.request('inpatient-doctor', `${stay.path}/surgeries/start`, {
        requestId,
        expectedRequestVersion: execInput.expectedRequestVersion,
        procedureId: procedure.id,
        catalogVersion: procedure.version,
        note: '开始冠脉造影操作以验证 onCommit 事务语义',
      }),
    )
    const startedExecution = started.data.inProgress.find(item => item.requestId === requestId)!
    expect(angioEvents).toHaveLength(0)

    const rawDoctor = sessionContextSchema.parse(
      await (await pciFixture.request('inpatient-doctor', '/api/auth/context')).json(),
    ).actor
    const doctorContext = {
      actorId: rawDoctor.actorId,
      epoch: rawDoctor.epoch,
      roleCode: rawDoctor.roleCode,
      scenarioRunId: rawDoctor.scenarioRunId,
      workspaceId: rawDoctor.workspaceId,
      ...(rawDoctor.locationId === undefined ? {} : { locationId: rawDoctor.locationId }),
      ...(rawDoctor.organizationId === undefined ? {} : { organizationId: rawDoctor.organizationId }),
      ...(rawDoctor.practitionerId === undefined ? {} : { practitionerId: rawDoctor.practitionerId }),
      ...(rawDoctor.practitionerRoleId === undefined ? {} : { practitionerRoleId: rawDoctor.practitionerRoleId }),
    }
    const commands = new CommandExecutor(pciFixture.runtime.database, pciFixture.runtime.fhir)
    const resultSchema = z.object({ scheduled: z.boolean() }).strict()

    const countReports = () => (
      pciFixture.runtime.database.driver.prepare(
        'SELECT COUNT(*) AS count FROM inpatient_angiography_report WHERE procedure_id = ?',
      ).get(startedExecution.id) as { count: number }
    ).count
    const countOutbox = () => (
      pciFixture.runtime.database.driver.prepare(
        "SELECT COUNT(*) AS count FROM outbox_event WHERE kind = 'inpatient.angiography.report' AND dedup_key = ?",
      ).get(`angiography:${startedExecution.id}`) as { count: number }
    ).count

    // 1. Error thrown AFTER schedule(...) inside CommandExecutor.execute -> SQLite rollback AND 0 domain events
    expect(() => commands.execute(
      {
        context: doctorContext,
        dataSchema: resultSchema,
        expectedVersions: {},
        idempotencyKey: `angio-rollback-${randomUUID()}`,
        input: { admissionId: stay.admissionId, procedureId: startedExecution.id, mode: 'rollback' },
        operation: 'inpatient.angiography.schedule.rollback-check',
      },
      (transaction) => {
        pciFixture.runtime.diagnostics.scheduleInpatientAngiography(
          doctorContext,
          stay.admissionId,
          startedExecution.id,
          transaction,
        )
        throw new Error('Forced post-schedule transaction failure')
      },
    )).toThrow('Forced post-schedule transaction failure')

    await new Promise(resolveImmediate => setImmediate(resolveImmediate))
    expect(countReports()).toBe(0)
    expect(countOutbox()).toBe(0)
    expect(angioEvents).toHaveLength(0)

    // 2. Clean commit -> persisted row + outbox entry + exactly 1 domain event
    const commitKey = `angio-commit-${randomUUID()}`
    const commitInvocation = {
      context: doctorContext,
      dataSchema: resultSchema,
      expectedVersions: {},
      idempotencyKey: commitKey,
      input: { admissionId: stay.admissionId, procedureId: startedExecution.id, mode: 'commit' },
      operation: 'inpatient.angiography.schedule.commit-check',
    }
    const committed = commands.execute(commitInvocation, (transaction) => {
      pciFixture.runtime.diagnostics.scheduleInpatientAngiography(
        doctorContext,
        stay.admissionId,
        startedExecution.id,
        transaction,
      )
      return { data: { scheduled: true }, effects: [] }
    })

    await new Promise(resolveImmediate => setImmediate(resolveImmediate))
    expect(committed.data).toEqual({ scheduled: true })
    expect(countReports()).toBe(1)
    expect(countOutbox()).toBe(1)
    expect(angioEvents).toHaveLength(1)
    expect(angioEvents[0]).toMatchObject({
      admissionId: stay.admissionId,
      procedureId: startedExecution.id,
      status: 'processing',
      version: 1,
      issuedAt: null,
    })

    // 3. Idempotent replay with same key -> returns stored response with 0 additional deliveries
    const replayed = commands.execute(commitInvocation, () => {
      throw new Error('Idempotent replay must not re-run command handler')
    })
    await new Promise(resolveImmediate => setImmediate(resolveImmediate))
    expect(replayed.requestId).toBe(committed.requestId)
    expect(replayed.auditId).toBe(committed.auditId)
    expect(angioEvents).toHaveLength(1)
  })
})
