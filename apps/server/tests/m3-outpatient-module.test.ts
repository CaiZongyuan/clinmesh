import { randomUUID } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { doctorCaseHistorySchema } from '@clinmesh/contracts/agent'
import {
  clinicalCatalogSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  createPatientResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  classifyPayerTypeFromInsuranceDisplay,
  patientPayerTypeExtensionUrl,
  readPatientPayerTypeExtension,
  resolveChangesetDiagnosisSetPrimaryState,
} from '../src/modules/outpatient/domain/outpatient-rules.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  createCdsModule,
  type CdsPort,
} from '../src/modules/cds/index.ts'
import {
  createClinicalEvidenceModule,
  createUnconnectedExternalEvidenceSourceProvider,
  type ClinicalEvidencePort,
  type DiseasePackDeclarationReadPort,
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
  OUTPATIENT_PORT,
  canTransitionOutpatientCase,
  createOutpatientModule,
  evaluateEncounterCompletionGate,
  type OutpatientPort,
} from '../src/modules/outpatient/index.ts'
import {
  createPharmacyModule,
  type PharmacyPort,
} from '../src/modules/pharmacy/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
} from './fixtures/billing-test-adapters.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { FinancialAcceptanceProvider } from './fixtures/complete-synthetic-outpatient.ts'
import { signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { defaultOutpatientGateDocument } from './fixtures/outpatient-order-gate.ts'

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

function createStubOutpatientPort(): OutpatientPort {
  return createProxyStub<OutpatientPort>('OutpatientPort')
}

function commandRequestInit(
  cookie: string,
  body: unknown,
  method: 'POST' | 'PUT' = 'POST',
  idempotencyKey = randomUUID(),
) {
  return {
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': idempotencyKey,
      origin: 'http://localhost',
    },
    method,
  }
}

describe('M3.5 Outpatient module', () => {
  const temporaryDirectories: string[] = []
  const closeCallbacks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      const callback = closeCallbacks.pop()
      await callback?.()
    }
    while (temporaryDirectories.length > 0) {
      const directory = temporaryDirectories.pop()
      if (directory !== undefined) {
        await rm(directory, { force: true, recursive: true })
      }
    }
  })

  it('keeps modules/outpatient/domain pure, enforces 23-table SQL ownership in infra/ only, forbids reverse/legacy imports, and decomposes workflow-service.ts', () => {
    const outpatientDir = resolve(SERVER_SRC_DIR, 'modules/outpatient')
    const files = globSync('**/*.ts', { cwd: outpatientDir })
      .map(item => item.replaceAll('\\', '/'))
      .sort()

    expect(files.length).toBeGreaterThanOrEqual(15)

    // Decomposed sub-services exist (no 4,500-line god class!)
    const requiredSubServices = [
      'application/consultation-reply-attempts.ts',
      'application/outpatient-case-source-service.ts',
      'application/outpatient-clinical-document-service.ts',
      'application/outpatient-consultation-service.ts',
      'application/outpatient-diagnosis-service.ts',
      'application/outpatient-registration-service.ts',
      'application/outpatient-service.ts',
      'application/outpatient-triage-service.ts',
      'application/outpatient-workflow-context.ts',
      'domain/outpatient-rules.ts',
      'domain/workflow-error.ts',
      'http/routes.ts',
      'infra/outpatient-case-repository.ts',
      'infra/outpatient-consultation-repository.ts',
      'infra/outpatient-diagnosis-repository.ts',
      'infra/outpatient-document-repository.ts',
      'module.ts',
      'ports.ts',
      'index.ts',
    ]
    for (const required of requiredSubServices) {
      expect(files, `Expected decomposed file modules/outpatient/${required}`).toContain(required)
    }

    // Legacy composition/ directory is retired completely (zero composition/workflow-service.ts god class)
    expect(existsSync(resolve(SERVER_SRC_DIR, 'composition'))).toBe(false)

    // 旧问诊记录表与推荐执行表均已退役，诊前补充病史新增 previsit_intake_session。
    const ownedTables = getTablesByOwner('outpatient')
    expect(ownedTables).toEqual([
      'clinical_document_draft',
      'clinical_document_quality',
      'clinical_document_quality_review',
      'clinical_document_sign_preview',
      'clinical_draft',
      'clinical_sign_preview',
      'consultation',
      'consultation_reply_attempt',
      'consultation_reply_intent',
      'consultation_turn',
      'diagnosis_confirmation',
      'diagnosis_entry',
      'diagnosis_state',
      'doctor_consideration_disposition',
      'outpatient_case',
      'outpatient_case_responsibility',
      'outpatient_case_source',
      'previsit_intake_session',
      'registration',
      'registration_number_authority',
      'registration_number_counter',
      'signed_clinical_document',
      'triage_record',
    ])
    expect(ownedTables).toHaveLength(23)
    const ownedTableSet = new Set(ownedTables)

    const sqlTableRegex = /(?<!\bDO\s)\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z][a-z0-9_]*)\b/gi

    for (const rel of files) {
      const source = readFileSync(resolve(outpatientDir, rel), 'utf8')
      const lineCount = source.split('\n').length
      expect(lineCount, `modules/outpatient/${rel} must not be a 4,500-line monolith`).toBeLessThan(2_200)

      // No legacy application/ imports and no reverse imports to inpatient or drg-cn
      expect(source, `modules/outpatient/${rel} must never import legacy application/`).not.toMatch(
        /from\s+['"](?:\.\.\/)+application\//,
      )
      expect(source, `modules/outpatient/${rel} must never import inpatient or drg-cn`).not.toMatch(
        /from\s+['"](?:\.\.\/)+(?:inpatient|drg-cn)(?:\/|$)/,
      )
      // Same-layer L2 -> L2 imports must target ports.ts ONLY
      expect(source, `modules/outpatient/${rel} must only import L2 peers via ports.ts`).not.toMatch(
        /from\s+['"](?:\.\.\/)+(?:cds|diagnostics|pharmacy|billing)\/(?!ports\.ts)/,
      )

      if (rel.startsWith('domain/')) {
        expect(source, `modules/outpatient/${rel} must be pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process|[^'"]*infrastructure\/sqlite)/,
        )
        expect(source, `modules/outpatient/${rel} must not access process.env`).not.toMatch(/\bprocess\.env\b/)
      }

      if (!rel.startsWith('infra/')) {
        expect(source, `SQL prepare() is forbidden outside infra/: modules/outpatient/${rel}`).not.toMatch(
          /\.prepare\s*\(/,
        )
      } else {
        const cteNames = new Set(
          [...source.matchAll(/\bWITH(?:\s+RECURSIVE)?\s+([a-z][a-z0-9_]*)(?:\s*\([^)]*\))?\s+AS\b/gi)]
            .map(m => m[1]?.toLowerCase())
            .filter((name): name is string => name !== undefined),
        )
        for (const match of source.matchAll(sqlTableRegex)) {
          const table = match[1]?.toLowerCase()
          if (table === undefined || table === 'json_each' || table === 'sqlite_master' || cteNames.has(table)) continue
          expect(
            ownedTableSet.has(table),
            `modules/outpatient/${rel} referenced table "${table}" owned by "${getTableOwnership(table) ?? 'unknown'}"`,
          ).toBe(true)
        }
      }
    }

    const catalogEntry = CANONICAL_MODULE_CATALOG.find(item => item.id === 'outpatient')
    expect(catalogEntry).toMatchObject({
      id: 'outpatient',
      layer: 2,
      tier: 'domain',
      dependsOn: ['identity', 'hospital-catalog', 'clinical-evidence'],
      implementedInModuleHost: true,
    })
  })

  it('evaluates pure outpatient state transitions and the 7-point encounter completion gate accurately', () => {
    // Pure state transitions
    expect(canTransitionOutpatientCase('awaiting-triage', 'awaiting-doctor')).toBe(true)
    expect(canTransitionOutpatientCase('awaiting-doctor', 'first-visit')).toBe(true)
    expect(canTransitionOutpatientCase('first-visit', 'completed')).toBe(true)
    expect(canTransitionOutpatientCase('completed', 'first-visit')).toBe(false)
    expect(canTransitionOutpatientCase('awaiting-triage', 'completed')).toBe(false)

    // 7-point encounter completion gate: blocked state
    const blocked = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '3',
      primaryDiagnosisConfirmed: false,
      signedDocumentContent: undefined,
      requiredReportsAcknowledged: false,
      firstUnacknowledgedReportKind: 'imaging',
      medicationConclusionRecorded: false,
      hasPendingDocumentDraft: true,
      pendingInvestigationDraftTarget: 'laboratory',
      hasPendingDiagnosisDraft: true,
      hasPendingMedicationDraft: true,
    })
    expect(blocked.canComplete).toBe(false)
    expect(blocked.items).toHaveLength(7)
    expect(blocked.items.map(item => item.code)).toEqual([
      'primary-diagnosis-confirmed',
      'clinical-document-signed',
      'required-reports-acknowledged',
      'medication-conclusion-recorded',
      'no-pending-drafts',
      'disposition-complete',
      'follow-up-complete',
    ])
    expect(blocked.items.every(item => item.status === 'incomplete')).toBe(true)
    expect(blocked.items.find(item => item.code === 'required-reports-acknowledged')?.target).toBe('imaging')
    expect(blocked.items.find(item => item.code === 'no-pending-drafts')?.target).toBe('clinical-document')

    // 7-point encounter completion gate: investigation draft pending prioritizes investigation target
    const pendingLabDraft = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '4',
      primaryDiagnosisConfirmed: true,
      signedDocumentContent: defaultOutpatientGateDocument,
      requiredReportsAcknowledged: true,
      firstUnacknowledgedReportKind: undefined,
      medicationConclusionRecorded: true,
      hasPendingDocumentDraft: false,
      pendingInvestigationDraftTarget: 'laboratory',
      hasPendingDiagnosisDraft: false,
      hasPendingMedicationDraft: false,
    })
    expect(pendingLabDraft.canComplete).toBe(false)
    expect(pendingLabDraft.items.find(item => item.code === 'no-pending-drafts')).toMatchObject({
      status: 'incomplete',
      target: 'laboratory',
    })

    // 7-point encounter completion gate: all 7 satisfied
    const ready = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '5',
      primaryDiagnosisConfirmed: true,
      signedDocumentContent: defaultOutpatientGateDocument,
      requiredReportsAcknowledged: true,
      firstUnacknowledgedReportKind: undefined,
      medicationConclusionRecorded: true,
      hasPendingDocumentDraft: false,
      pendingInvestigationDraftTarget: undefined,
      hasPendingDiagnosisDraft: false,
      hasPendingMedicationDraft: false,
    })
    expect(ready.canComplete).toBe(true)
    expect(ready.items.every(item => item.status === 'complete')).toBe(true)

    // Mild-observation tier: preliminary primary diagnosis passes only when explicitly allowed, never on zero diagnosis
    const mildReady = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '6',
      primaryDiagnosisConfirmed: false,
      primaryDiagnosisPreliminary: true,
      allowPreliminaryPrimaryDiagnosis: true,
      signedDocumentContent: defaultOutpatientGateDocument,
      requiredReportsAcknowledged: true,
      firstUnacknowledgedReportKind: undefined,
      medicationConclusionRecorded: true,
      hasPendingDocumentDraft: false,
      pendingInvestigationDraftTarget: undefined,
      hasPendingDiagnosisDraft: false,
      hasPendingMedicationDraft: false,
    })
    expect(mildReady.canComplete).toBe(true)
    expect(mildReady.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'complete',
      statusText: '已录初步/观察诊断（无用药路径可完诊）',
    })

    const strictPreliminary = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '6',
      primaryDiagnosisConfirmed: false,
      primaryDiagnosisPreliminary: true,
      allowPreliminaryPrimaryDiagnosis: false,
      signedDocumentContent: defaultOutpatientGateDocument,
      requiredReportsAcknowledged: true,
      firstUnacknowledgedReportKind: undefined,
      medicationConclusionRecorded: true,
      hasPendingDocumentDraft: false,
      pendingInvestigationDraftTarget: undefined,
      hasPendingDiagnosisDraft: false,
      hasPendingMedicationDraft: false,
    })
    expect(strictPreliminary.canComplete).toBe(false)
    expect(strictPreliminary.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: '主诊断仍为初步',
    })

    const zeroDiagnosis = evaluateEncounterCompletionGate({
      encounterId: 'enc-1',
      encounterStatus: 'in-progress',
      encounterVersion: '6',
      primaryDiagnosisConfirmed: false,
      primaryDiagnosisPreliminary: false,
      allowPreliminaryPrimaryDiagnosis: true,
      signedDocumentContent: defaultOutpatientGateDocument,
      requiredReportsAcknowledged: true,
      firstUnacknowledgedReportKind: undefined,
      medicationConclusionRecorded: true,
      hasPendingDocumentDraft: false,
      pendingInvestigationDraftTarget: undefined,
      hasPendingDiagnosisDraft: false,
      hasPendingMedicationDraft: false,
    })
    expect(zeroDiagnosis.canComplete).toBe(false)
    expect(zeroDiagnosis.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: '待确认主诊断',
    })
  })

  it('enforces narrowed ModuleHost dependency rules (identity, hospital-catalog, clinical-evidence), allows booting without optional L2 peers, and registers OUTPATIENT_PORT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-outpatient-standalone-'))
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
      workspaceName: 'Outpatient 独立装配空间',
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
          throw new Error('Unused in standalone boot test')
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

    const cdsStub = createProxyStub<CdsPort>('CdsPort', {
      guidelineTopics: createProxyStub<CdsPort['guidelineTopics']>('CdsGuidelineTopicPort'),
    })
    const diagnosticsStub = createProxyStub<DiagnosticsPort>('DiagnosticsPort')
    const pharmacyStub = createProxyStub<PharmacyPort>('PharmacyPort')
    const outpatientStub = createStubOutpatientPort()

    const identityMod = createIdentityModule({ identity })
    const catalogMod = createHospitalCatalogModule({ hospitalPackService })
    const billingMod = createBillingModule({ billing })
    const clinicalEvidenceMod = createClinicalEvidenceModule({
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
    })
    const cdsMod = createCdsModule({ cds: cdsStub })
    const diagnosticsMod = createDiagnosticsModule({ diagnostics: diagnosticsStub })
    const pharmacyMod = createPharmacyModule({ pharmacy: pharmacyStub })
    const outpatientMod = createOutpatientModule({ outpatient: outpatientStub })

    // Missing any of the 3 hard dependencies rejects with ModuleGraphError
    const requiredDeps = [
      { id: 'identity' as const, mod: identityMod },
      { id: 'hospital-catalog' as const, mod: catalogMod },
      { id: 'clinical-evidence' as const, mod: clinicalEvidenceMod },
    ]
    for (const omitted of requiredDeps) {
      const subset = requiredDeps.filter(item => item.id !== omitted.id)
      await expect(ModuleHost.boot({
        allowDomainSubset: true,
        modules: [...subset.map(item => item.mod), outpatientMod],
        enabledModules: [...subset.map(item => item.id), 'outpatient'],
      })).rejects.toThrow(ModuleGraphError)
    }

    // Minimal outpatient-only slice boots cleanly WITHOUT billing, cds, diagnostics, or pharmacy
    const minimalHost = await ModuleHost.boot({
      allowDomainSubset: true,
      commands,
      modules: [identityMod, catalogMod, clinicalEvidenceMod, outpatientMod],
      enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'outpatient'],
    })
    expect(minimalHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'clinical-evidence',
      'outpatient',
    ])
    expect(minimalHost.ports.resolve(OUTPATIENT_PORT)).toBe(outpatientStub)
    await minimalHost.shutdown()

    // Clean boot with all optional L2 peers in topological order
    const host = await ModuleHost.boot({
      commands,
      modules: [identityMod, catalogMod, billingMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod, outpatientMod],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy', 'outpatient'],
    })

    expect([...host.bootedModules].toSorted()).toEqual([
      'billing',
      'cds',
      'clinical-evidence',
      'diagnostics',
      'hospital-catalog',
      'identity',
      'outpatient',
      'pharmacy',
    ])
    expect(host.ports.resolve(OUTPATIENT_PORT)).toBe(outpatientStub)

    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks['outpatient']).toMatchObject({
      ok: true,
      details: {
        ownedTableCount: 23,
      },
    })

    await host.shutdown()
  })

  it('routes the full outpatient HTTP journey via ModuleHost (registration -> triage -> consultation -> structured clinical document sign -> diagnosis -> doctor recommendations -> 7-point completion gate -> completed history & revision)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-outpatient-e2e-'))
    temporaryDirectories.push(directory)
    const password = 'outpatient-e2e-password-123'
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'outpatient-e2e-auth-secret-32-chars-min',
      chatCompletionsProvider: new FinancialAcceptanceProvider(),
      consultationModel: 'synthetic-consultation-test',
      cursorSecret: 'outpatient-e2e-cursor-secret-32-chars-min',
      databasePath: join(directory, 'hospital.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      patientPersonaModel: 'synthetic-persona-test',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    closeCallbacks.push(() => runtime.close())

    // 1. Verify ModuleHost booted outpatient & DataGovernance profile reports it implemented
    expect([...runtime.moduleHost.bootedModules].toSorted()).toEqual([
      'agent-runtime',
      'billing',
      'case-simulation',
      'cds',
      'clinical-evidence',
      'clinical-proposal',
      'data-governance',
      'diagnostics',
      'drg-cn',
      'fhir-interop',
      'hospital-catalog',
      'identity',
      'imaging-viewer',
      'inpatient',
      'longitudinal-care',
      'outpatient',
      'pharmacy',
      'previsit',
      'voice',
    ])
    expect(runtime.moduleHost.ports.resolve(OUTPATIENT_PORT)).toBe(runtime.outpatient)

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    const assemblyResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(assemblyResp.status).toBe(200)
    const assembly = await assemblyResp.json() as {
      bootedModuleHostModules: string[]
      availableModules: Array<{ id: string; implementedInModuleHost: boolean }>
    }
    expect(assembly.bootedModuleHostModules).toContain('outpatient')
    expect(assembly.availableModules.find(m => m.id === 'outpatient')?.implementedInModuleHost).toBe(true)

    // 2. CSRF protection on outpatient mutation route (missing Origin -> 403 CSRF_REJECTED)
    const csrfBlocked = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1988-05-12', gender: 'female', identifier: 'SYN-M35-CSRF', name: '张测试' },
      }),
    })
    expect(csrfBlocked.status).toBe(403)

    // 3. Registration catalog -> create patient -> register
    const regCatalogResp = await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(regCatalogResp.status).toBe(200)
    const regCatalog = registrationCatalogSchema.parse(await regCatalogResp.json())
    expect(regCatalog.departments.length).toBeGreaterThan(0)
    expect(regCatalog.visitTypes.length).toBeGreaterThan(0)
    expect(regCatalog.locations.length).toBeGreaterThan(0)

    const createPatientResp = await runtime.app.request(
      '/api/his/v1/patients',
      commandRequestInit(registrarCookie, {
        expectedVersions: {},
        input: {
          birthDate: '1985-03-14',
          gender: 'male',
          identifier: 'SYN-M35-E2E-001',
          name: '李门诊测试',
        },
      }),
    )
    expect(createPatientResp.status).toBe(200)
    const createdPatient = createPatientResponseSchema.parse(await createPatientResp.json()).data.patient

    const registerResp = await runtime.app.request(
      '/api/his/v1/registrations/actions/register',
      commandRequestInit(registrarCookie, {
        expectedVersions: {
          [`Patient/${createdPatient.id}`]: createdPatient.versionId,
        },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId: createdPatient.id,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
    )
    expect(registerResp.status, await registerResp.clone().text()).toBe(200)
    const registered = registrationResponseSchema.parse(await registerResp.json()).data
    expect(registered.registrationId).toBeTruthy()

    // 4. Triage queue -> record triage
    const triageQueueResp = await runtime.app.request('/api/his/v1/triage/queue?status=pending&page=1&pageSize=20', {
      headers: { cookie: triageCookie },
    })
    expect(triageQueueResp.status).toBe(200)
    const triageQueue = await triageQueueResp.json() as {
      items: Array<{
        caseId: string
        encounterId: string
        encounterVersion: string
        taskId: string
        taskVersion: string
      }>
    }
    const triageItem = triageQueue.items.find(item => item.encounterId === registered.encounterId)
    expect(triageItem).toBeDefined()

    const triageResp = await runtime.app.request(
      `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`,
      commandRequestInit(triageCookie, {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: triageItem!.encounterVersion,
          [`Task/${triageItem!.taskId}`]: triageItem!.taskVersion,
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 78, systolicMmHg: 122 },
          chiefComplaint: '咽痛伴低热两天',
          heightCm: 174,
          oxygenSaturationPct: 98,
          pulseBpm: 80,
          respirationBpm: 16,
          temperatureC: 37.6,
          weightKg: 70,
        },
      }),
    )
    expect(triageResp.status).toBe(200)
    triageResponseSchema.parse(await triageResp.json())

    // 5. Start consultation on walk-in case (verifies walk-in doctor workbench & start event)
    const doctorQueueResp = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorQueueResp.status).toBe(200)
    const walkinQueue = doctorQueueSchema.parse(await doctorQueueResp.json())
    const walkinCaseId = triageItem!.caseId
    const walkinQueueItem = walkinQueue.items.find(item => item.caseId === walkinCaseId)
    expect(walkinQueueItem?.arrivedAt).toBeTruthy()
    expect(walkinQueueItem).toBeDefined()
    expect(walkinQueueItem).not.toHaveProperty('payerType')
    const walkinDetailResp = await runtime.app.request(`/api/his/v1/doctor/cases/${walkinCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(walkinDetailResp.status).toBe(200)
    const walkinDetail = doctorCaseDetailSchema.parse(await walkinDetailResp.json())
    expect(walkinDetail.payerType).toBeUndefined()

    const walkinStartResp = await runtime.app.request(
      `/api/his/v1/encounters/${walkinDetail.encounter.id}/actions/start-first-visit`,
      commandRequestInit(doctorCookie, {
        expectedVersions: {
          [`Encounter/${walkinDetail.encounter.id}`]: walkinDetail.encounter.versionId,
          [`Task/${walkinDetail.taskId}`]: walkinDetail.taskVersion,
        },
        input: {},
      }),
    )
    expect(walkinStartResp.status).toBe(200)
    startVisitResponseSchema.parse(await walkinStartResp.json())

    // 6. Independent consultation case: 7-point completion gate -> structured clinical doc sign -> diagnosis -> recommendations -> completion -> history & revision
    const startedConsultation = await startConsultationCase(runtime, password)
    const caseId = startedConsultation.outpatientCaseId
    const syntheticQueueResp = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20', {
      headers: { cookie: doctorCookie },
    })
    expect(syntheticQueueResp.status).toBe(200)
    const syntheticQueue = doctorQueueSchema.parse(await syntheticQueueResp.json())
    const syntheticQueueItem = syntheticQueue.items.find(item => item.caseId === caseId)
    expect(syntheticQueueItem?.arrivedAt).toBeTruthy()
    expect(syntheticQueueItem?.payerType).toBe('social-insurance')
    expect(readPatientPayerTypeExtension(runtime.fhir.read(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      'Patient',
      startedConsultation.patientId,
    ))).toBe('social-insurance')
    const billingLookup = vi.spyOn(runtime.billing, 'listInsuredPatientIds')
    runtime.outpatient.context.attachPorts({ hasBilling: false })
    try {
      const withoutBillingResp = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20', {
        headers: { cookie: doctorCookie },
      })
      expect(withoutBillingResp.status).toBe(200)
      const withoutBilling = doctorQueueSchema.parse(await withoutBillingResp.json())
      expect(withoutBilling.items.find(item => item.caseId === caseId)?.payerType).toBe('social-insurance')
      expect(withoutBilling.items.find(item => item.caseId === walkinCaseId)).not.toHaveProperty('payerType')
      const extensionOnly = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctorCookie } })).json())
      const unknownPayer = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${walkinCaseId}`, { headers: { cookie: doctorCookie } })).json())
      expect(extensionOnly.payerType).toBe('social-insurance')
      expect(unknownPayer.payerType).toBeUndefined()
      expect(billingLookup).not.toHaveBeenCalled()
    } finally {
      runtime.outpatient.context.attachPorts({ hasBilling: true })
      billingLookup.mockRestore()
    }
    const authoritativeBilling = vi.spyOn(runtime.billing, 'listInsuredPatientIds').mockReturnValue(new Set([walkinDetail.patient.id]))
    try {
      const billingPayer = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${walkinCaseId}`, { headers: { cookie: doctorCookie } })).json())
      expect(billingPayer.payerType).toBe('social-insurance')
    } finally { authoritativeBilling.mockRestore() }
    const startConsultResp = await runtime.app.request(
      `/api/his/v1/encounters/${startedConsultation.encounterId}/actions/start-first-visit`,
      commandRequestInit(doctorCookie, {
        expectedVersions: {
          [`Encounter/${startedConsultation.encounterId}`]: startedConsultation.encounterVersion,
          [`Task/${startedConsultation.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    )
    expect(startConsultResp.status).toBe(200)
    startVisitResponseSchema.parse(await startConsultResp.json())

    // Completion preview before clinical work -> blocked with 7-point gate items
    const completionBeforeResp = await runtime.app.request(
      `/api/his/v1/encounters/${startedConsultation.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )
    expect(completionBeforeResp.status).toBe(200)
    const completionBefore = encounterCompletionPreviewSchema.parse(await completionBeforeResp.json())
    expect(completionBefore.canComplete).toBe(false)
    expect(completionBefore.items).toHaveLength(7)

    // Structured clinical document: draft -> preview-sign -> sign
    const detailActiveResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(detailActiveResp.status).toBe(200)
    let detail = doctorCaseDetailSchema.parse(await detailActiveResp.json())
    let encounterExpected = { [`Encounter/${detail.encounter.id}`]: detail.encounter.versionId }

    const saveDocResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/clinical-document/draft`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: {
          document: {
            ...defaultOutpatientGateDocument,
            chiefComplaint: '咽痛伴低热两天。',
            disposition: '嘱多饮水、注意休息，暂无需药物治疗，症状加重及时复诊。',
            followUp: '3 日后如发热或咽痛无缓解，门诊复诊复查。',
          },
          expectedDraftVersion: detail.clinicalDocument?.draft?.version ?? 0,
        },
      }, 'PUT'),
    )
    expect(saveDocResp.status).toBe(200)
    const savedDoc = clinicalDocumentDraftResponseSchema.parse(await saveDocResp.json()).data

    const previewDocResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/clinical-document/actions/preview-sign`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: { expectedDraftVersion: savedDoc.draftVersion },
      }),
    )
    expect(previewDocResp.status).toBe(200)
    const docPreview = clinicalDocumentSignPreviewResponseSchema.parse(await previewDocResp.json()).data

    const signDocResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/clinical-document/actions/sign`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: { commitToken: docPreview.commitToken, previewId: docPreview.previewId },
      }),
    )
    expect(signDocResp.status).toBe(200)
    const signedDoc = clinicalDocumentSignResponseSchema.parse(await signDocResp.json()).data
    expect(signedDoc.compositionId).toBeTruthy()

    // 7. Diagnosis draft & confirm via outpatient routes + doctor recommendations batch confirmation & receipt
    const catalogResp = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogResp.status).toBe(200)
    const catalog = clinicalCatalogSchema.parse(await catalogResp.json())
    expect(catalog.diagnoses.length).toBeGreaterThan(0)
    const primaryDiag = catalog.diagnoses[0]!

    const saveDiagResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/diagnosis/draft`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: {
          entries: [{ catalogItemId: primaryDiag.id, role: 'primary' }],
          expectedDraftVersion: 0,
        },
      }, 'PUT'),
    )
    expect(saveDiagResp.status).toBe(200)
    const savedDiag = diagnosisDraftResponseSchema.parse(await saveDiagResp.json()).data

    const confirmDiagResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/diagnosis/actions/confirm`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: { expectedDraftVersion: savedDiag.draftVersion },
      }),
    )
    expect(confirmDiagResp.status).toBe(200)
    const confirmedDiag = confirmDiagnosisResponseSchema.parse(await confirmDiagResp.json()).data
    expect(confirmedDiag.diagnosisVersion).toBeGreaterThanOrEqual(1)

    // 退役批量确认及专用回执入口，现有已确认诊断保持不变。
    if (catalog.diagnoses.length > 1) {
      const detailAfterDiagResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
        headers: { cookie: doctorCookie },
      })
      const detailAfterDiag = doctorCaseDetailSchema.parse(await detailAfterDiagResp.json())
      const secondaryDiag = catalog.diagnoses[1]!
      const recIdempotencyKey = randomUUID()
      const recConfirmResp = await runtime.app.request(
        `/api/his/v1/doctor/cases/${caseId}/recommendations/diagnosis/actions/confirm`,
        commandRequestInit(doctorCookie, {
          expectedVersions: {
            [`Encounter/${detailAfterDiag.encounter.id}`]: detailAfterDiag.encounter.versionId,
          },
          input: {
            expectedDraftVersion: confirmedDiag.diagnosisVersion,
            selections: [
              { source: 'manual', kind: 'diagnosis', catalogItemId: primaryDiag.id, role: 'primary' },
              { source: 'manual', kind: 'diagnosis', catalogItemId: secondaryDiag.id, role: 'secondary' },
            ],
          },
        }, 'POST', recIdempotencyKey),
      )
      expect(recConfirmResp.status, await recConfirmResp.clone().text()).toBe(404)

      const recReceiptResp = await runtime.app.request(
        `/api/his/v1/doctor/cases/${caseId}/recommendations/diagnosis/confirmations/${recIdempotencyKey}`,
        { headers: { cookie: doctorCookie } },
      )
      expect(recReceiptResp.status, await recReceiptResp.clone().text()).toBe(404)
      const unchanged = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctorCookie } })).json())
      expect(unchanged.diagnosis?.confirmation?.id).toBe(confirmedDiag.confirmation.id)
      expect(unchanged.diagnosis?.confirmation?.entries).toHaveLength(1)
    }

    // 8. Record medication conclusion (no-medication) via Pharmacy module so all 7 completion gates pass
    const detailBeforeMedResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
      headers: { cookie: doctorCookie },
    })
    detail = doctorCaseDetailSchema.parse(await detailBeforeMedResp.json())
    encounterExpected = { [`Encounter/${detail.encounter.id}`]: detail.encounter.versionId }

    const noMedResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/medication-conclusion/actions/confirm-no-medication`,
      commandRequestInit(doctorCookie, {
        expectedVersions: encounterExpected,
        input: { expectedDraftVersion: detail.medicationConclusion?.draftVersion ?? 0 },
      }),
    )
    expect(noMedResp.status).toBe(200)
    confirmNoMedicationResponseSchema.parse(await noMedResp.json())

    // 8b. Doctor case history lookup during active consultation
    const historyResp = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/history?source=visible-source&page=1&pageSize=10`,
      { headers: { cookie: doctorCookie } },
    )
    expect(historyResp.status, await historyResp.clone().text()).toBe(200)
    doctorCaseHistorySchema.parse(await historyResp.json())

    // 9. Verify 7-point completion gate now ready & complete encounter
    const completionReadyResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/completion`,
      { headers: { cookie: doctorCookie } },
    )
    expect(completionReadyResp.status).toBe(200)
    const completionReady = encounterCompletionPreviewSchema.parse(await completionReadyResp.json())
    expect(completionReady.canComplete).toBe(true)
    expect(completionReady.items.every(item => item.status === 'complete')).toBe(true)

    const completeResp = await runtime.app.request(
      `/api/his/v1/encounters/${detail.encounter.id}/actions/complete`,
      commandRequestInit(doctorCookie, {
        expectedVersions: {
          [`Encounter/${detail.encounter.id}`]: completionReady.encounterVersion,
        },
        input: {},
      }),
    )
    expect(completeResp.status).toBe(200)
    const completedResult = encounterCompletionResponseSchema.parse(await completeResp.json()).data
    expect(completedResult.encounterVersion).toBeTruthy()

    // 10. Completed cases list, completed case detail & post-completion clinical document revision
    const completedListResp = await runtime.app.request('/api/his/v1/doctor/completed-cases?page=1&pageSize=20', {
      headers: { cookie: doctorCookie },
    })
    expect(completedListResp.status).toBe(200)
    const completedList = doctorCompletedCaseListSchema.parse(await completedListResp.json())
    expect(completedList.items.some(item => item.caseId === caseId)).toBe(true)

    const completedDetailResp = await runtime.app.request(`/api/his/v1/doctor/completed-cases/${caseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(completedDetailResp.status).toBe(200)
    const completedDetail = doctorCompletedCaseDetailSchema.parse(await completedDetailResp.json())
    expect(completedDetail.caseId).toBe(caseId)

    const reviseResp = await runtime.app.request(
      `/api/his/v1/clinical-documents/${signedDoc.compositionId}/actions/revise`,
      commandRequestInit(doctorCookie, {
        expectedVersions: {
          [`Composition/${signedDoc.compositionId}`]: signedDoc.compositionVersion,
          [`Encounter/${detail.encounter.id}`]: completedResult.encounterVersion,
        },
        input: {
          document: {
            ...defaultOutpatientGateDocument,
            chiefComplaint: '咽痛伴低热两天（修订补充）。',
            disposition: '嘱多饮水、注意休息，暂无需药物治疗，症状加重及时复诊。',
            followUp: '3 日后如发热或咽痛无缓解，门诊复诊复查。',
          },
          reason: '补充查体及随访说明',
        },
      }),
    )
    expect(reviseResp.status).toBe(200)
    const revised = clinicalDocumentRevisionResponseSchema.parse(await reviseResp.json()).data
    expect(revised.revisionNumber).toBe(2)
  })

  it('classifies patient payerType from insurance display and FHIR payer-type extension', () => {
    expect(classifyPayerTypeFromInsuranceDisplay('基本医疗保险')).toBe('social-insurance')
    expect(classifyPayerTypeFromInsuranceDisplay('模拟城镇职工医保')).toBe('social-insurance')
    expect(classifyPayerTypeFromInsuranceDisplay('社保')).toBe('social-insurance')
    expect(classifyPayerTypeFromInsuranceDisplay('自费')).toBe('self-pay')
    expect(classifyPayerTypeFromInsuranceDisplay('Self-pay')).toBe('self-pay')
    expect(classifyPayerTypeFromInsuranceDisplay('')).toBe('self-pay')
    expect(classifyPayerTypeFromInsuranceDisplay(undefined)).toBe('self-pay')

    expect(readPatientPayerTypeExtension({
      id: 'pat-1',
      resourceType: 'Patient',
      extension: [{ url: patientPayerTypeExtensionUrl, valueCode: 'social-insurance' }],
    })).toBe('social-insurance')
    expect(readPatientPayerTypeExtension({
      id: 'pat-2',
      resourceType: 'Patient',
      extension: [{ url: patientPayerTypeExtensionUrl, valueCode: 'self-pay' }],
    })).toBe('self-pay')
    expect(readPatientPayerTypeExtension({
      id: 'pat-3',
      resourceType: 'Patient',
    })).toBeUndefined()
  })

  it('resolves changeset diagnosis-set primary verification tier with legacyConfirmation parity', () => {
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary', verificationStatus: 'confirmed' }],
    }, false)).toBe('confirmed')
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary', verificationStatus: 'provisional' }],
    }, false)).toBe('preliminary')
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary', verificationStatus: 'unconfirmed' }],
    }, false)).toBe('preliminary')
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary', verificationStatus: 'refuted' }],
    }, false)).toBe('missing')
    // Legacy confirmation omitting verificationStatus defaults to confirmed on general visits, provisional on specialist visits
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary' }],
    }, false)).toBe('confirmed')
    expect(resolveChangesetDiagnosisSetPrimaryState({
      items: [{ role: 'primary' }],
    }, true)).toBe('preliminary')
    expect(resolveChangesetDiagnosisSetPrimaryState({ items: [] }, false)).toBe('missing')
  })
})
