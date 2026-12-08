import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billingCaseSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  diagnosisDraftResponseSchema,
  dispenseResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionResponseSchema,
  issuePrescriptionResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  scenarioStateSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientFullCatalogSchema,
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
  inpatientPharmacyListSchema,
  inpatientPharmacyResponseSchema,
  inpatientPharmacySchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  orderSetDraftBundleSchema,
  orderSetTemplateListSchema,
} from '@clinmesh/contracts/order-set-templates'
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
import {
  CDS_PORT,
  createCdsModule,
  type CdsPort,
} from '../src/modules/cds/index.ts'
import {
  createClinicalEvidenceModule,
  createUnconnectedExternalEvidenceSourceProvider,
  type ClinicalEvidencePort,
} from '../src/modules/clinical-evidence/index.ts'
import { CANONICAL_MODULE_CATALOG } from '../src/modules/data-governance/domain/schemas.ts'
import {
  createDiagnosticsModule,
  type DiagnosticsPort,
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
  PHARMACY_DOMAIN_EVENTS,
  PHARMACY_INPATIENT_EXECUTION_ADMINISTERED_EVENT,
  PHARMACY_INPATIENT_EXECUTION_DISPENSED_EVENT,
  PHARMACY_INPATIENT_ORDER_ISSUED_EVENT,
  PHARMACY_PORT,
  PHARMACY_PRESCRIPTION_DISPENSED_EVENT,
  PHARMACY_PRESCRIPTION_ISSUED_EVENT,
  PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT,
  createPharmacyModule,
  type PharmacyInpatientExecutionAdministeredPayload,
  type PharmacyInpatientExecutionDispensedPayload,
  type PharmacyInpatientOrderIssuedPayload,
  type PharmacyPort,
  type PharmacyPrescriptionDispensedPayload,
  type PharmacyPrescriptionIssuedPayload,
  type PharmacyPrescriptionWithdrawnPayload,
} from '../src/modules/pharmacy/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
} from '../src/composition/billing-context-adapter.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { FinancialAcceptanceProvider } from './fixtures/complete-synthetic-outpatient.ts'
import { signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function createStubCdsPort(): CdsPort {
  const unsupported = () => {
    throw new Error('Stub CdsPort method not implemented for standalone boot test')
  }
  return {
    guidelineTopics: {
      listTopicDefinitions: unsupported,
      getTopicDefinition: unsupported,
      collectActivePackTopicIds: unsupported,
      readTopicSource: unsupported,
      extractSupplementaryIndicators: unsupported,
    },
    setDiseasePacks: () => undefined,
    readOutpatientClinicalScores: unsupported,
    readOutpatientGuidelineTopics: unsupported,
    readOutpatientBedsideQuestionnaire: unsupported,
    recordOutpatientBedsideQuestionnaire: unsupported,
    recordOutpatientRiskAssessment: unsupported,
    previewOutpatientClinicalQuality: unsupported,
    readOutpatientClinicalQuality: unsupported,
    outpatientClinicalScoreSnapshot: unsupported,
    inpatientClinicalScoreSnapshot: unsupported,
    evaluateOutpatientPrescriptionQuality: unsupported,
    evaluateOutpatientCompletionQuality: unsupported,
    evaluateInpatientOrderQuality: unsupported,
    evaluateInpatientDischargeQuality: unsupported,
    evaluateInpatientPciPlanQuality: unsupported,
    checkOrderIndication: unsupported,
    mergeChecks: unsupported,
    enforceOrderIndication: unsupported,
    readInpatientClinicalScores: unsupported,
    readInpatientGuidelineTopics: unsupported,
    readInpatientBedsideQuestionnaire: unsupported,
    recordInpatientBedsideQuestionnaire: unsupported,
    recordInpatientVitalSigns: unsupported,
    recordInpatientRiskAssessment: unsupported,
    previewInpatientClinicalQuality: unsupported,
    readInpatientClinicalQuality: unsupported,
    satisfiedBedsideCodes: unsupported,
    latestRiskAssessment: unsupported,
    latestInpatientVitalSigns: unsupported,
    latestInpatientVitalSignsWithWeight: unsupported,
    medicationSafety: unsupported,
    medicationClasses: unsupported,
    inpatientSafetyDose: unsupported,
    enforceClinicalQuality: unsupported,
    readOutpatientClinicalPrompts: unsupported,
    dismissOutpatientClinicalPrompt: unsupported,
    readInpatientClinicalPrompts: unsupported,
    dismissInpatientClinicalPrompt: unsupported,
  }
}

function createStubDiagnosticsPort(): DiagnosticsPort {
  const unsupported = () => {
    throw new Error('Stub DiagnosticsPort method not implemented for standalone boot test')
  }
  return {
    attachEventBus: () => undefined,
    detachEventBus: () => undefined,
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
}

function createStubPharmacyPort(): {
  readonly port: PharmacyPort
  readonly attachedCount: () => number
  readonly detachedCount: () => number
} {
  let attached = 0
  let detached = 0
  const unsupported = () => {
    throw new Error('Stub PharmacyPort method not implemented for standalone boot test')
  }
  const port: PharmacyPort = {
    attachEventBus: () => {
      attached += 1
    },
    detachEventBus: () => {
      detached += 1
    },
    outpatientMedicationCatalogSlice: unsupported,
    doctorRecommendationMedications: unsupported,
    medicationConclusionState: unsupported,
    completedCaseMedicationConclusion: unsupported,
    medicationCompletionStatus: unsupported,
    hasNoMedicationConclusion: unsupported,
    hasActiveUndispensedPrescription: unsupported,
    hasPrescriptionDraftState: unsupported,
    assertMedicationAllergies: unsupported,
    assertMedicationCatalogRules: unsupported,
    readLegacyDraftPrescriptionSummary: unsupported,
    listCasePrescriptionMedicationRequestIds: unsupported,
    readLegacyCasePrescription: unsupported,
    readLegacyDraftPrescriptionByCase: unsupported,
    readLegacyDraftPrescriptionById: unsupported,
    listLegacyPrescriptionItemsWithCatalog: unsupported,
    listLegacyPrescriptionItemIds: unsupported,
    countEpochPrescriptions: unsupported,
    insertLegacyDraftPrescription: unsupported,
    incrementLegacyDraftPrescriptionVersion: unsupported,
    insertLegacyPrescriptionItem: unsupported,
    updateLegacyPrescriptionItem: unsupported,
    deleteLegacyPrescriptionItem: unsupported,
    markLegacyPrescriptionSigned: unsupported,
    freezeLegacyPrescriptionItemCoverage: unsupported,
    applySavePrescriptionDraft: unsupported,
    applyIssuePrescription: unsupported,
    savePrescriptionDraft: unsupported,
    deletePrescriptionDraft: unsupported,
    issuePrescription: unsupported,
    confirmNoMedication: unsupported,
    withdrawPrescription: unsupported,
    pharmacyQueue: unsupported,
    reviewPrescription: unsupported,
    dispensePrescription: unsupported,
    listOrderSetTemplates: unsupported,
    readOutpatientOrderSetDrafts: unsupported,
    readInpatientOrderSetDrafts: unsupported,
    inpatientPharmacyList: unsupported,
    readInpatientPharmacy: unsupported,
    inpatientClinicalCatalog: unsupported,
    readInpatientClinical: unsupported,
    issueInpatientOrder: unsupported,
    actionInpatientOrder: unsupported,
    dispenseInpatientExecution: unsupported,
    administerInpatientExecution: unsupported,
    completeInpatientServiceExecution: unsupported,
    requestInpatientPrnExecution: unsupported,
    readInpatientCharges: unsupported,
    reverseInpatientCharge: unsupported,
    confirmInpatientDiagnosis: unsupported,
    applyDueInpatientExecutions: unsupported,
    hasPendingInpatientOrders: unsupported,
    hasPendingInpatientExecutions: unsupported,
    previewAutoStopPreopOrders: unsupported,
    requestStopInpatientOrdersForSurgeryCompletion: unsupported,
    listInpatientSurgeryMedications: unsupported,
    insertInpatientSurgeryMedication: unsupported,
    listInventoryLotsByMedication: unsupported,
    hasInventoryLotForMedication: unsupported,
    insertInventoryLot: unsupported,
    listInpatientCatalogMedications: unsupported,
    listInpatientMedicationsForHistory: unsupported,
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

describe('M3.4 L2 Pharmacy & Orders (modules/pharmacy) vertical module', () => {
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

  async function setupRuntime() {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-pharmacy-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new FinancialAcceptanceProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  function commandHeaders(cookie: string, idempotencyKey = randomUUID()) {
    return {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': idempotencyKey,
      origin: 'http://localhost',
    }
  }

  it('enforces pure domain/, strict 16-table SQL ownership, same-layer ports.ts-only imports, and zero reverse imports', () => {
    const pharmacyDir = resolve(SERVER_SRC_DIR, 'modules/pharmacy')
    const files = globSync('**/*.ts', { cwd: pharmacyDir }).map(rel => rel.replaceAll('\\', '/')).toSorted()

    expect(files).toEqual(expect.arrayContaining([
      'application/inpatient-orders.ts',
      'application/order-set-draft-service.ts',
      'application/outpatient-prescription-service.ts',
      'application/pharmacy-events.ts',
      'application/pharmacy-service.ts',
      'domain/order-set-template-registry.ts',
      'domain/pharmacy-helpers.ts',
      'http/routes.ts',
      'index.ts',
      'infra/pharmacy-repository.ts',
      'module.ts',
      'ports.ts',
    ]))

    const ownedTables = getTablesByOwner('pharmacy')
    expect(ownedTables).toHaveLength(16)
    const ownedTableSet = new Set(ownedTables)

    for (const rel of files) {
      const source = readFileSync(resolve(pharmacyDir, rel), 'utf8')

      // Never import from legacy src/application/ or higher/peer forbidden modules
      expect(source, `modules/pharmacy/${rel} must never import legacy src/application/`).not.toMatch(
        /\.\.\/\.\.\/application\//,
      )
      expect(source, `modules/pharmacy/${rel} must never import outpatient/inpatient/drg-cn`).not.toMatch(
        /from\s+['"](?:\.\.\/)+(?:outpatient|inpatient|drg-cn)(?:\/|$)/,
      )
      // Same-layer L2 -> L2 imports (billing, cds, diagnostics) must ONLY target ports.ts
      expect(source, `modules/pharmacy/${rel} must only import billing/cds/diagnostics via ports.ts`).not.toMatch(
        /from\s+['"](?:\.\.\/)+(?:billing|cds|diagnostics)\/(?!ports\.ts)/,
      )

      if (rel.startsWith('domain/')) {
        expect(source, `modules/pharmacy/${rel} must be pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `modules/pharmacy/${rel} must not import sqlite infrastructure`).not.toMatch(
          /infrastructure\/sqlite\//,
        )
        expect(source, `modules/pharmacy/${rel} must not access process.env`).not.toMatch(/\bprocess\.env\b/)
      }

      if (!rel.startsWith('infra/')) {
        expect(source, `SQL queries only allowed in infra/: modules/pharmacy/${rel}`).not.toMatch(
          /\.driver\.(?:prepare|exec)\s*\(/,
        )
      } else {
        const referencedTables = extractSqlTableIdentifiers(source)
        if (/\.driver\.(?:prepare|exec)\s*\(/.test(source)) {
          expect(referencedTables.length).toBeGreaterThan(0)
        }
        for (const table of referencedTables) {
          expect(
            ownedTableSet.has(table),
            `modules/pharmacy/${rel} referenced table "${table}" owned by "${getTableOwnership(table) ?? 'unknown'}"`,
          ).toBe(true)
        }
      }
    }

    const catalogEntry = CANONICAL_MODULE_CATALOG.find(item => item.id === 'pharmacy')
    expect(catalogEntry).toMatchObject({
      id: 'pharmacy',
      layer: 2,
      tier: 'domain',
      dependsOn: ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics'],
      implementedInModuleHost: true,
    })
  })

  it('enforces ModuleHost dependency rules (identity, hospital-catalog, billing, cds, diagnostics), registers PHARMACY_PORT & 6 domain events, and detaches cleanly on shutdown', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-pharmacy-standalone-'))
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
      workspaceName: 'Pharmacy 独立装配空间',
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

    const cdsStub = createStubCdsPort()
    const diagnosticsStub = createStubDiagnosticsPort()
    const pharmacyStub = createStubPharmacyPort()

    const identityMod = createIdentityModule({ identity })
    const catalogMod = createHospitalCatalogModule({ hospitalPackService })
    const billingMod = createBillingModule({ billing })
    const clinicalEvidenceMod = createClinicalEvidenceModule({
      clinicalEvidence: {
        externalEvidenceSource: createUnconnectedExternalEvidenceSourceProvider(),
        diseasePacks: { registry: { listEffective: () => [] } },
        attachOutpatientSubjectResolver: () => undefined,
        attachInpatientSubjectResolver: () => undefined,
        attachExternalVisibleHistoryReader: () => undefined,
        attachExamScorer: () => undefined,
      } as unknown as ClinicalEvidencePort,
    })
    const cdsMod = createCdsModule({ cds: cdsStub })
    const diagnosticsMod = createDiagnosticsModule({ diagnostics: diagnosticsStub })
    const pharmacyMod = createPharmacyModule({ pharmacy: pharmacyStub.port })

    // Missing any of the 5 dependencies rejects with ModuleGraphError
    await expect(ModuleHost.boot({
      modules: [catalogMod, billingMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod],
      enabledModules: ['hospital-catalog', 'billing', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy'],
    })).rejects.toThrow(ModuleGraphError)

    await expect(ModuleHost.boot({
      modules: [identityMod, billingMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod],
      enabledModules: ['identity', 'billing', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy'],
    })).rejects.toThrow(ModuleGraphError)

    await expect(ModuleHost.boot({
      modules: [identityMod, catalogMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod],
      enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy'],
    })).rejects.toThrow(ModuleGraphError)

    await expect(ModuleHost.boot({
      modules: [identityMod, catalogMod, billingMod, diagnosticsMod, pharmacyMod],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'diagnostics', 'pharmacy'],
    })).rejects.toThrow(ModuleGraphError)

    await expect(ModuleHost.boot({
      modules: [identityMod, catalogMod, billingMod, clinicalEvidenceMod, cdsMod, pharmacyMod],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'clinical-evidence', 'cds', 'pharmacy'],
    })).rejects.toThrow(ModuleGraphError)

    // Clean boot with all dependencies (including clinical-evidence required by cds)
    const host = await ModuleHost.boot({
      modules: [identityMod, catalogMod, billingMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy'],
    })

    expect(host.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'pharmacy',
    ])
    expect(host.ports.resolve(CDS_PORT)).toBe(cdsStub)
    expect(host.ports.resolve(PHARMACY_PORT)).toBe(pharmacyStub.port)
    expect(pharmacyStub.attachedCount()).toBe(1)
    expect(pharmacyStub.detachedCount()).toBe(0)

    const registeredKinds = new Set(host.events.registeredKinds())
    for (const descriptor of PHARMACY_DOMAIN_EVENTS) {
      expect(registeredKinds.has(descriptor.kind)).toBe(true)
    }

    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks.pharmacy).toMatchObject({
      ok: true,
      details: {
        ownedTableCount: 16,
        domainEventCount: 6,
      },
    })

    await host.shutdown()
    expect(pharmacyStub.detachedCount()).toBe(1)
  })

  it('serves outpatient prescription, pharmacy queue, withdrawal, no-medication, and order-set HTTP routes via ModuleHost with CSRF and idempotent events', async () => {
    const { password, runtime } = await setupRuntime()

    // 1. Runtime booted pharmacy and DataGovernance profile reports it implemented
    expect(runtime.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'pharmacy',
      'outpatient',
      'inpatient',
      'case-simulation',
      'agent-runtime',
      'fhir-interop',
      'voice',
    ])
    expect(runtime.moduleHost.ports.resolve(PHARMACY_PORT)).toBe(runtime.pharmacy)

    const issuedEvents: PharmacyPrescriptionIssuedPayload[] = []
    const dispensedEvents: PharmacyPrescriptionDispensedPayload[] = []
    const withdrawnEvents: PharmacyPrescriptionWithdrawnPayload[] = []
    const unsubIssued = runtime.moduleHost.events.subscribe(PHARMACY_PRESCRIPTION_ISSUED_EVENT, event => {
      issuedEvents.push(event.payload)
    })
    const unsubDispensed = runtime.moduleHost.events.subscribe(PHARMACY_PRESCRIPTION_DISPENSED_EVENT, event => {
      dispensedEvents.push(event.payload)
    })
    const unsubWithdrawn = runtime.moduleHost.events.subscribe(PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT, event => {
      withdrawnEvents.push(event.payload)
    })
    closeCallbacks.push(() => {
      unsubIssued()
      unsubDispensed()
      unsubWithdrawn()
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)

    const assemblyResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(assemblyResp.status).toBe(200)
    const assembly = await assemblyResp.json() as {
      bootedModuleHostModules: string[]
      availableModules: Array<{ id: string; implementedInModuleHost: boolean }>
    }
    expect(assembly.bootedModuleHostModules).toContain('pharmacy')
    expect(assembly.availableModules.find(m => m.id === 'pharmacy')?.implementedInModuleHost).toBe(true)

    // 2. Order-set templates route (all + scope=outpatient)
    const allTemplatesResp = await runtime.app.request('/api/his/v1/catalogs/order-set-templates', {
      headers: { cookie: doctorCookie },
    })
    expect(allTemplatesResp.status).toBe(200)
    const allTemplates = orderSetTemplateListSchema.parse(await allTemplatesResp.json())
    expect(allTemplates.items.length).toBeGreaterThanOrEqual(6)

    const outpatientTemplatesResp = await runtime.app.request('/api/his/v1/catalogs/order-set-templates?scope=outpatient', {
      headers: { cookie: doctorCookie },
    })
    expect(outpatientTemplatesResp.status).toBe(200)
    const outpatientTemplates = orderSetTemplateListSchema.parse(await outpatientTemplatesResp.json())
    expect(outpatientTemplates.items.every(item => item.scopes.includes('outpatient'))).toBe(true)

    // Helper: start an active outpatient consultation with signed document and confirmed diagnosis
    const startReadyOutpatientCase = async (diagnosisId: string) => {
      const started = await startConsultationCase(runtime, password)
      const encounterRef = `Encounter/${started.encounterId}`
      const firstVisitResp = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
        {
          method: 'POST',
          headers: commandHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: {
              [encounterRef]: started.encounterVersion,
              [`Task/${started.doctorTaskId}`]: '1',
            },
            input: {},
          }),
        },
      )
      expect(firstVisitResp.status).toBe(200)
      const firstVisit = z.object({ data: z.object({ encounterVersion: z.string() }) }).parse(await firstVisitResp.json())

      await signInitialOutpatientDocument(runtime, doctorCookie, started.outpatientCaseId)

      const dxDraftResp = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`, {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: firstVisit.data.encounterVersion },
          input: { entries: [{ catalogItemId: diagnosisId, role: 'primary' }], expectedDraftVersion: 0 },
        }),
      })
      expect(dxDraftResp.status).toBe(200)
      const dxDraft = diagnosisDraftResponseSchema.parse(await dxDraftResp.json()).data

      const dxConfirmResp = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`, {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: firstVisit.data.encounterVersion },
          input: { expectedDraftVersion: dxDraft.draftVersion },
        }),
      })
      expect(dxConfirmResp.status).toBe(200)
      const encounterVersion = confirmDiagnosisResponseSchema.parse(await dxConfirmResp.json()).data.encounterVersion
      return {
        caseId: started.outpatientCaseId,
        encounterId: started.encounterId,
        encounterRef,
        encounterVersion,
      }
    }

    // 3. Case 1: Draft -> Delete -> Re-save -> Issue -> Complete -> Pay -> Queue -> Review -> Dispense
    const case1 = await startReadyOutpatientCase('diagnosis-fever')

    // CSRF guard on prescription mutation without Origin
    const csrfBlocked = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ expectedVersions: {}, input: { expectedDraftVersion: 0, items: [] } }),
    })
    expect(csrfBlocked.status).toBe(403)
    expect(await csrfBlocked.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    // Outpatient order-set drafts route
    const outpatientDraftsResp = await runtime.app.request(`/api/his/v1/doctor/cases/${case1.caseId}/order-set-drafts`, {
      headers: { cookie: doctorCookie },
    })
    expect(outpatientDraftsResp.status).toBe(200)
    const outpatientDrafts = orderSetDraftBundleSchema.parse(await outpatientDraftsResp.json())
    expect(outpatientDrafts.target).toMatchObject({ caseId: case1.caseId, scope: 'outpatient' })

    const rxItem = {
      catalogItemId: 'medication-acetaminophen',
      courseDays: 3,
      doseText: '500 mg',
      frequencyCode: 'TID',
      quantity: 9,
      routeCode: 'PO',
    }

    // Save draft
    const saved1Resp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [case1.encounterRef]: case1.encounterVersion },
        input: { expectedDraftVersion: 0, items: [rxItem] },
      }),
    })
    expect(saved1Resp.status, await saved1Resp.clone().text()).toBe(200)
    const saved1 = prescriptionDraftResponseSchema.parse(await saved1Resp.json()).data

    // Delete draft
    const deletedResp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/draft`, {
      method: 'DELETE',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [case1.encounterRef]: case1.encounterVersion },
        input: { expectedDraftVersion: saved1.draftVersion },
      }),
    })
    expect(deletedResp.status, await deletedResp.clone().text()).toBe(200)
    const deleted = prescriptionDraftResponseSchema.parse(await deletedResp.json()).data
    expect(deleted.draftVersion).toBe(saved1.draftVersion + 1)

    // Re-save draft
    const saved2Resp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [case1.encounterRef]: case1.encounterVersion },
        input: { expectedDraftVersion: deleted.draftVersion, items: [rxItem] },
      }),
    })
    expect(saved2Resp.status, await saved2Resp.clone().text()).toBe(200)
    const saved2 = prescriptionDraftResponseSchema.parse(await saved2Resp.json()).data

    // Issue prescription with idempotency replay check
    const issueKey = randomUUID()
    const issueBody = JSON.stringify({
      expectedVersions: { [case1.encounterRef]: case1.encounterVersion },
      input: { expectedDraftVersion: saved2.draftVersion },
    })
    const issuedResp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/actions/issue`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie, issueKey),
      body: issueBody,
    })
    expect(issuedResp.status, await issuedResp.clone().text()).toBe(200)
    const issuedPayload = issuePrescriptionResponseSchema.parse(await issuedResp.json())
    const issuedRx = issuedPayload.data.prescription

    const replayIssuedResp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/prescription/actions/issue`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie, issueKey),
      body: issueBody,
    })
    expect(replayIssuedResp.status).toBe(200)
    expect(issuePrescriptionResponseSchema.parse(await replayIssuedResp.json())).toEqual(issuedPayload)
    expect(issuedEvents).toHaveLength(1)
    expect(issuedEvents[0]).toMatchObject({
      prescriptionId: issuedRx.id,
      caseId: case1.caseId,
      encounterId: case1.encounterId,
      itemCount: 1,
      isExternal: false,
    })

    // Complete encounter & settle medication payment so prescription enters pharmacy queue
    const detailBeforeComplete = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${case1.caseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const completeResp = await runtime.app.request(`/api/his/v1/encounters/${case1.encounterId}/actions/complete`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [case1.encounterRef]: detailBeforeComplete.encounter.versionId },
        input: {},
      }),
    })
    expect(completeResp.status, await completeResp.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeResp.json())

    const billingCase = billingCaseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/billing/cases/${case1.caseId}`, {
        headers: { cookie: cashierCookie },
      })).json(),
    )
    const medCharge = billingCase.charges.find(charge => charge.category === 'medication')!
    expect(medCharge).toBeDefined()

    const payExpectedVersions = {
      [`ChargeItem/${medCharge.chargeItemId}`]: String(medCharge.chargeVersion),
    }
    const previewPayResp = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST',
      headers: commandHeaders(cashierCookie),
      body: JSON.stringify({
        expectedVersions: payExpectedVersions,
        input: {
          caseId: case1.caseId,
          category: 'medication',
          chargeItemId: medCharge.chargeItemId,
          simulatorRule: 'success',
        },
      }),
    })
    expect(previewPayResp.status, await previewPayResp.clone().text()).toBe(200)
    const payPreview = paymentPreviewResponseSchema.parse(await previewPayResp.json()).data

    const confirmPayResp = await runtime.app.request(`/api/his/v1/payments/${payPreview.previewId}/actions/confirm`, {
      method: 'POST',
      headers: commandHeaders(cashierCookie),
      body: JSON.stringify({
        expectedVersions: payExpectedVersions,
        input: { commitToken: payPreview.commitToken },
      }),
    })
    expect(confirmPayResp.status, await confirmPayResp.clone().text()).toBe(200)
    paymentResponseSchema.parse(await confirmPayResp.json())

    // Pharmacy queue (pending) -> Review -> Dispense -> Queue (completed)
    const pendingQueue = pharmacyQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/pharmacy/queue?status=pending&pageSize=20', {
        headers: { cookie: pharmacistCookie },
      })).json(),
    )
    const queueItem = pendingQueue.items.find(item => item.prescriptionId === issuedRx.id)!
    expect(queueItem).toBeDefined()

    const rxExpectedVersions = {
      [`Encounter/${queueItem.encounterId}`]: queueItem.encounterVersion,
      ...Object.fromEntries(queueItem.medications.map(med => [
        `MedicationRequest/${med.medicationRequestId}`,
        med.medicationRequestVersion,
      ])),
    }
    const reviewResp = await runtime.app.request(`/api/his/v1/prescriptions/${queueItem.prescriptionId}/actions/review`, {
      method: 'POST',
      headers: commandHeaders(pharmacistCookie),
      body: JSON.stringify({
        expectedVersions: rxExpectedVersions,
        input: { expectedPrescriptionVersion: queueItem.prescriptionVersion, note: '药师审核通过，用法用量适宜。' },
      }),
    })
    expect(reviewResp.status, await reviewResp.clone().text()).toBe(200)
    const review = prescriptionReviewResponseSchema.parse(await reviewResp.json()).data

    const dispenseResp = await runtime.app.request(`/api/his/v1/prescriptions/${queueItem.prescriptionId}/actions/dispense`, {
      method: 'POST',
      headers: commandHeaders(pharmacistCookie),
      body: JSON.stringify({
        expectedVersions: rxExpectedVersions,
        input: {
          expectedPrescriptionVersion: review.prescriptionVersion,
          lotSelections: queueItem.medications.map(med => ({
            lotId: med.lots[0]!.id,
            expectedVersion: med.lots[0]!.version,
            quantity: med.quantity,
          })),
        },
      }),
    })
    expect(dispenseResp.status, await dispenseResp.clone().text()).toBe(200)
    const dispensed = dispenseResponseSchema.parse(await dispenseResp.json()).data
    expect(dispensed.status).toBe('completed')
    expect(dispensedEvents).toHaveLength(1)
    expect(dispensedEvents[0]).toMatchObject({
      prescriptionId: queueItem.prescriptionId,
      caseId: case1.caseId,
      status: 'completed',
    })

    const completedQueue = pharmacyQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/pharmacy/queue?status=completed&pageSize=20', {
        headers: { cookie: pharmacistCookie },
      })).json(),
    )
    expect(completedQueue.items.some(item => item.prescriptionId === issuedRx.id)).toBe(true)

    // 4. Case 2: Issue & Withdraw prescription + Confirm no-medication conclusion (on a fresh runtime)
    const second = await setupRuntime()
    const unsubWithdrawn2 = second.runtime.moduleHost.events.subscribe(PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT, event => {
      withdrawnEvents.push(event.payload)
    })
    closeCallbacks.push(() => unsubWithdrawn2())

    const secondDoctorCookie = await signIn(second.runtime, 'doctor@demo.clinmesh.local', second.password)
    const started2 = await startConsultationCase(second.runtime, second.password)
    const encounter2Ref = `Encounter/${started2.encounterId}`
    const firstVisit2Resp = await second.runtime.app.request(
      `/api/his/v1/encounters/${started2.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(secondDoctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [encounter2Ref]: started2.encounterVersion,
            [`Task/${started2.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(firstVisit2Resp.status).toBe(200)
    const firstVisit2 = z.object({ data: z.object({ encounterVersion: z.string() }) }).parse(await firstVisit2Resp.json())
    await signInitialOutpatientDocument(second.runtime, secondDoctorCookie, started2.outpatientCaseId)
    const dxDraft2Resp = await second.runtime.app.request(`/api/his/v1/encounters/${started2.encounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: commandHeaders(secondDoctorCookie),
      body: JSON.stringify({
        expectedVersions: { [encounter2Ref]: firstVisit2.data.encounterVersion },
        input: { entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary' }], expectedDraftVersion: 0 },
      }),
    })
    expect(dxDraft2Resp.status).toBe(200)
    const dxDraft2 = diagnosisDraftResponseSchema.parse(await dxDraft2Resp.json()).data
    const dxConfirm2Resp = await second.runtime.app.request(`/api/his/v1/encounters/${started2.encounterId}/diagnosis/actions/confirm`, {
      method: 'POST',
      headers: commandHeaders(secondDoctorCookie),
      body: JSON.stringify({
        expectedVersions: { [encounter2Ref]: firstVisit2.data.encounterVersion },
        input: { expectedDraftVersion: dxDraft2.draftVersion },
      }),
    })
    expect(dxConfirm2Resp.status).toBe(200)
    const encounter2Version = confirmDiagnosisResponseSchema.parse(await dxConfirm2Resp.json()).data.encounterVersion

    const save2Resp = await second.runtime.app.request(`/api/his/v1/encounters/${started2.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: commandHeaders(secondDoctorCookie),
      body: JSON.stringify({
        expectedVersions: { [encounter2Ref]: encounter2Version },
        input: { expectedDraftVersion: 0, items: [rxItem] },
      }),
    })
    expect(save2Resp.status).toBe(200)
    const draft2 = prescriptionDraftResponseSchema.parse(await save2Resp.json()).data

    const issue2Resp = await second.runtime.app.request(`/api/his/v1/encounters/${started2.encounterId}/prescription/actions/issue`, {
      method: 'POST',
      headers: commandHeaders(secondDoctorCookie),
      body: JSON.stringify({
        expectedVersions: { [encounter2Ref]: encounter2Version },
        input: { expectedDraftVersion: draft2.draftVersion },
      }),
    })
    expect(issue2Resp.status).toBe(200)
    const issued2 = issuePrescriptionResponseSchema.parse(await issue2Resp.json()).data

    const withdrawResp = await second.runtime.app.request(`/api/his/v1/prescriptions/${issued2.prescription.id}/actions/withdraw`, {
      method: 'POST',
      headers: commandHeaders(secondDoctorCookie),
      body: JSON.stringify({
        expectedVersions: Object.fromEntries(
          issued2.prescription.items.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion]),
        ),
        input: { expectedPrescriptionVersion: issued2.prescription.version },
      }),
    })
    expect(withdrawResp.status, await withdrawResp.clone().text()).toBe(200)
    const withdrawn = withdrawPrescriptionResponseSchema.parse(await withdrawResp.json()).data
    expect(withdrawn.status).toBe('withdrawn')
    expect(withdrawnEvents).toHaveLength(1)
    expect(withdrawnEvents[0]).toMatchObject({
      prescriptionId: issued2.prescription.id,
      caseId: started2.outpatientCaseId,
    })

    const noMedResp = await second.runtime.app.request(
      `/api/his/v1/encounters/${started2.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: commandHeaders(secondDoctorCookie),
        body: JSON.stringify({
          expectedVersions: { [encounter2Ref]: encounter2Version },
          input: { expectedDraftVersion: issued2.draftVersion },
        }),
      },
    )
    expect(noMedResp.status, await noMedResp.clone().text()).toBe(200)
    const noMed = confirmNoMedicationResponseSchema.parse(await noMedResp.json()).data
    expect(noMed.noMedication.id).toBeTruthy()
    expect(noMed.noMedication.version).toBe(1)
  })

  it('serves inpatient clinical catalog, order-set drafts, orders, verify, pharmacy queue, dispense, administer, service completion, PRN, and stop routes via ModuleHost', async () => {
    const { password, runtime } = await setupRuntime()

    const orderIssuedEvents: PharmacyInpatientOrderIssuedPayload[] = []
    const executionDispensedEvents: PharmacyInpatientExecutionDispensedPayload[] = []
    const executionAdministeredEvents: PharmacyInpatientExecutionAdministeredPayload[] = []
    const unsubOrder = runtime.moduleHost.events.subscribe(PHARMACY_INPATIENT_ORDER_ISSUED_EVENT, event => {
      orderIssuedEvents.push(event.payload)
    })
    const unsubDisp = runtime.moduleHost.events.subscribe(PHARMACY_INPATIENT_EXECUTION_DISPENSED_EVENT, event => {
      executionDispensedEvents.push(event.payload)
    })
    const unsubAdmin = runtime.moduleHost.events.subscribe(PHARMACY_INPATIENT_EXECUTION_ADMINISTERED_EVENT, event => {
      executionAdministeredEvents.push(event.payload)
    })
    closeCallbacks.push(() => {
      unsubOrder()
      unsubDisp()
      unsubAdmin()
    })

    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)

    const postInpatient = (cookie: string, path: string, input: unknown, key = randomUUID()) =>
      runtime.app.request(path, {
        method: 'POST',
        headers: commandHeaders(cookie, key),
        body: JSON.stringify({ input }),
      })

    // Create patient and admit to general ward
    const patientResp = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '药房模块住院患者', gender: 'female', birthDate: '1980-01-01', identifier: `SYN-${randomUUID()}` },
      }),
    })
    expect(patientResp.status).toBe(200)
    const patient = (await patientResp.json() as { data: { patient: { id: string; versionId: string } } }).data.patient

    const registered = inpatientCommandResponseSchema.parse(
      await (await postInpatient(registrarCookie, '/api/his/v1/inpatient/admissions', {
        expectedEpoch: 'epoch-1',
        patientId: patient.id,
        patientVersion: patient.versionId,
        admissionRoute: 'direct',
        wardId: 'ward-general',
        depositFen: 100000,
      })).json(),
    ).data.admission

    const admission = inpatientCommandResponseSchema.parse(
      await (await postInpatient(nurseCookie, `/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
        encounterVersion: registered.versionId,
        bedId: 'bed-general-1',
      })).json(),
    ).data.admission
    const basePath = `/api/his/v1/inpatient/admissions/${admission.id}`

    // 1. Clinical catalog, clinical detail, and inpatient order-set drafts
    const catalogResp = await runtime.app.request('/api/his/v1/inpatient/clinical-catalog', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogResp.status).toBe(200)
    const catalog = inpatientFullCatalogSchema.parse(await catalogResp.json())
    expect(catalog.medications.length).toBeGreaterThan(0)
    expect(catalog.services.length).toBeGreaterThan(0)

    const clinicalResp = await runtime.app.request(`${basePath}/clinical`, {
      headers: { cookie: doctorCookie },
    })
    expect(clinicalResp.status).toBe(200)
    const initialClinical = inpatientFullClinicalSchema.parse(await clinicalResp.json())

    const inpatientDraftsResp = await runtime.app.request(`${basePath}/order-set-drafts`, {
      headers: { cookie: doctorCookie },
    })
    expect(inpatientDraftsResp.status).toBe(200)
    const inpatientDrafts = orderSetDraftBundleSchema.parse(await inpatientDraftsResp.json())
    expect(inpatientDrafts.target).toMatchObject({ admissionId: admission.id, scope: 'inpatient' })

    // Confirm fever diagnosis so acetaminophen PRN is indicated
    const diagnosed = inpatientFullClinicalResponseSchema.parse(
      await (await postInpatient(doctorCookie, `${basePath}/diagnoses/confirm`, {
        encounterVersion: initialClinical.encounterVersion,
        expectedRevision: 0,
        entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary', admissionCondition: '1' }],
      })).json(),
    ).data

    // 2. Issue PRN medication order (idempotent event check) -> Verify -> Request PRN -> Pharmacy list/detail -> Dispense -> Administer -> Request stop -> Verify stop
    const medIssueKey = randomUUID()
    const medIssueInput = {
      encounterVersion: diagnosed.encounterVersion,
      duration: 'long',
      selection: {
        kind: 'medication',
        catalogItemId: 'medication-acetaminophen',
        catalogVersion: 1,
        doseText: '0.5 g',
        doseQuantity: 1,
        frequencyCode: 'PRN',
        routeCode: 'PO',
      },
    }
    const issuedMedResp = await postInpatient(doctorCookie, `${basePath}/orders/issue`, medIssueInput, medIssueKey)
    expect(issuedMedResp.status, await issuedMedResp.clone().text()).toBe(200)
    const issuedMedPayload = inpatientFullClinicalResponseSchema.parse(await issuedMedResp.json())

    // Replay same key must NOT emit a second domain event
    const replayMedResp = await postInpatient(doctorCookie, `${basePath}/orders/issue`, medIssueInput, medIssueKey)
    expect(replayMedResp.status).toBe(200)
    expect(inpatientFullClinicalResponseSchema.parse(await replayMedResp.json())).toEqual(issuedMedPayload)
    expect(orderIssuedEvents).toHaveLength(1)
    const medOrder = issuedMedPayload.data.orders[0]!
    expect(orderIssuedEvents[0]).toMatchObject({
      orderId: medOrder.id,
      admissionId: admission.id,
      kind: 'medication',
      duration: 'long',
      catalogItemId: 'medication-acetaminophen',
    })

    // Verify order
    const verifiedMedResp = await postInpatient(nurseCookie, `${basePath}/orders/verify`, {
      orderId: medOrder.id,
      expectedOrderVersion: medOrder.version,
    })
    expect(verifiedMedResp.status, await verifiedMedResp.clone().text()).toBe(200)
    const verifiedMedOrder = inpatientFullClinicalResponseSchema.parse(await verifiedMedResp.json()).data.orders[0]!
    expect(verifiedMedOrder.state).toBe('verified')

    // Request PRN execution
    const prnResp = await postInpatient(nurseCookie, `${basePath}/executions/request-prn`, {
      orderId: verifiedMedOrder.id,
      expectedOrderVersion: verifiedMedOrder.version,
      reason: '合成患者夜间体温升高',
    })
    expect(prnResp.status, await prnResp.clone().text()).toBe(200)
    const prnExecution = inpatientFullClinicalResponseSchema.parse(await prnResp.json()).data.executions[0]!
    expect(prnExecution.status).toBe('pending')

    // Inpatient pharmacy admissions list & detail
    const pharmacyList = inpatientPharmacyListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/pharmacy/admissions', {
        headers: { cookie: pharmacistCookie },
      })).json(),
    )
    expect(pharmacyList.items.some(item => item.admissionId === admission.id)).toBe(true)

    const inpatientPharmacy = inpatientPharmacySchema.parse(
      await (await runtime.app.request(`${basePath}/pharmacy`, {
        headers: { cookie: pharmacistCookie },
      })).json(),
    )
    const lot = inpatientPharmacy.medications.find(item => item.id === 'medication-acetaminophen')!.lots[0]!

    // Dispense execution
    const dispResp = await postInpatient(pharmacistCookie, `${basePath}/executions/dispense`, {
      executionId: prnExecution.id,
      expectedExecutionVersion: prnExecution.version,
      lotSelections: [{ lotId: lot.id, expectedVersion: lot.version, quantity: 1 }],
    })
    expect(dispResp.status, await dispResp.clone().text()).toBe(200)
    const dispensedView = inpatientPharmacyResponseSchema.parse(await dispResp.json()).data
    const dispensedExec = dispensedView.executions.find(item => item.id === prnExecution.id)!
    expect(dispensedExec.status).toBe('dispensed')
    expect(executionDispensedEvents).toHaveLength(1)
    expect(executionDispensedEvents[0]).toMatchObject({
      executionId: prnExecution.id,
      orderId: medOrder.id,
      admissionId: admission.id,
    })

    // Administer execution
    const adminResp = await postInpatient(nurseCookie, `${basePath}/executions/administer`, {
      executionId: dispensedExec.id,
      expectedExecutionVersion: dispensedExec.version,
    })
    expect(adminResp.status, await adminResp.clone().text()).toBe(200)
    const afterAdmin = inpatientFullClinicalResponseSchema.parse(await adminResp.json()).data
    expect(afterAdmin.executions.find(item => item.id === prnExecution.id)?.status).toBe('completed')
    expect(executionAdministeredEvents).toHaveLength(1)
    expect(executionAdministeredEvents[0]).toMatchObject({
      executionId: prnExecution.id,
      orderId: medOrder.id,
      admissionId: admission.id,
    })

    // Request stop & verify stop on the long-term PRN order
    const stopReqResp = await postInpatient(doctorCookie, `${basePath}/orders/request-stop`, {
      orderId: verifiedMedOrder.id,
      expectedOrderVersion: verifiedMedOrder.version,
      reason: '体温恢复正常，停用解热药',
    })
    expect(stopReqResp.status, await stopReqResp.clone().text()).toBe(200)
    const stopRequestedOrder = inpatientFullClinicalResponseSchema.parse(await stopReqResp.json()).data.orders
      .find(item => item.id === verifiedMedOrder.id)!
    expect(stopRequestedOrder.state).toBe('stop-requested')

    const verifyStopResp = await postInpatient(nurseCookie, `${basePath}/orders/verify-stop`, {
      orderId: stopRequestedOrder.id,
      expectedOrderVersion: stopRequestedOrder.version,
    })
    expect(verifyStopResp.status, await verifyStopResp.clone().text()).toBe(200)
    const stoppedOrder = inpatientFullClinicalResponseSchema.parse(await verifyStopResp.json()).data.orders
      .find(item => item.id === verifiedMedOrder.id)!
    expect(stoppedOrder.state).toBe('stopped')

    // 3. Issue, verify, and complete temporary service order
    const serviceIssueResp = await postInpatient(doctorCookie, `${basePath}/orders/issue`, {
      encounterVersion: afterAdmin.encounterVersion,
      duration: 'temporary',
      selection: {
        kind: 'service',
        serviceId: 'hospital-service-diabetes-education',
        serviceVersion: 1,
        quantity: 1,
      },
    })
    expect(serviceIssueResp.status, await serviceIssueResp.clone().text()).toBe(200)
    const serviceOrder = inpatientFullClinicalResponseSchema.parse(await serviceIssueResp.json()).data.orders
      .find(item => item.kind === 'service')!

    const verifiedServiceResp = await postInpatient(nurseCookie, `${basePath}/orders/verify`, {
      orderId: serviceOrder.id,
      expectedOrderVersion: serviceOrder.version,
    })
    expect(verifiedServiceResp.status).toBe(200)
    const serviceExecution = inpatientFullClinicalResponseSchema.parse(await verifiedServiceResp.json()).data.executions
      .find(item => item.orderId === serviceOrder.id)!

    // Advance virtual clock slightly to ensure execution is due
    const clock = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    expect(clock.virtualTime).toBeTruthy()

    const completeServiceResp = await postInpatient(nurseCookie, `${basePath}/executions/complete`, {
      executionId: serviceExecution.id,
      expectedExecutionVersion: serviceExecution.version,
    })
    expect(completeServiceResp.status, await completeServiceResp.clone().text()).toBe(200)
    const afterServiceComplete = inpatientFullClinicalResponseSchema.parse(await completeServiceResp.json()).data
    expect(afterServiceComplete.orders.find(item => item.id === serviceOrder.id)?.state).toBe('completed')
    expect(afterServiceComplete.chargesFen).toBeGreaterThan(0)
  })
})
