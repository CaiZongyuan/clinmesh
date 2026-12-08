import { createHash, randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientCatalogSchema,
  inpatientCommandResponseSchema,
  inpatientDetailSchema,
  inpatientReferralResponseSchema,
} from '@clinmesh/contracts/inpatient'
import {
  inpatientChargesSchema,
  inpatientFullClinicalResponseSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientDischargeResponseSchema,
  inpatientSettlementPreviewSchema,
  inpatientSettlementResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { inpatientRecordSchema } from '@clinmesh/contracts/inpatient-record'
import {
  inpatientSurgeryCatalogSchema,
  inpatientSurgeryRequestReasonSchema,
  inpatientSurgeryResponseSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import { inpatientTransferResponseSchema } from '@clinmesh/contracts/inpatient-transfer'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyPackageBoundaries } from '../../../scripts/verify/verify-package-boundaries.ts'
import { syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot } from '../src/modules/hospital-catalog/index.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import {
  DomainEventBus,
  InTransactionHookRegistry,
  ModuleGraphError,
  ModuleHost,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import { createBillingModule, type BillingPort } from '../src/modules/billing/index.ts'
import { createCdsModule, type CdsPort } from '../src/modules/cds/index.ts'
import {
  createClinicalEvidenceModule,
  createUnconnectedExternalEvidenceSourceProvider,
  type ClinicalEvidencePort,
} from '../src/modules/clinical-evidence/index.ts'
import { CANONICAL_MODULE_CATALOG } from '../src/modules/data-governance/index.ts'
import { createDiagnosticsModule, type DiagnosticsPort } from '../src/modules/diagnostics/index.ts'
import {
  HospitalPackService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import { createIdentityModule, type IdentityPort } from '../src/modules/identity/index.ts'
import {
  INPATIENT_ADMISSION_CREATED_EVENT,
  INPATIENT_DISCHARGE_SETTLED_EVENT,
  INPATIENT_DOMAIN_EVENTS,
  INPATIENT_PORT,
  INPATIENT_RECORD_ARCHIVED_EVENT,
  INPATIENT_SURGERY_COMPLETED_EVENT,
  INPATIENT_TRANSFER_COMPLETED_EVENT,
  InpatientError,
  InpatientEventPublisher,
  assertAdmissionBedActionAllowed,
  assertIntraoperativeExplanationHasNoAmounts,
  assertRecordNotArchived,
  assertSwapBedsAllowed,
  createInpatientModule,
  dischargeActionTransition,
  enumerateShanghaiBusinessMidnights,
  materialReductions,
  parseArchivedDrgCode,
  parseInpatientBirthWeightObservations,
  resolveActiveDepartureEvent,
  type InpatientAdmissionCreatedPayload,
  type InpatientDischargeSettledPayload,
  type InpatientPort,
  type InpatientRecordArchivedPayload,
  type InpatientSurgeryCompletedPayload,
  type InpatientTransferCompletedPayload,
} from '../src/modules/inpatient/index.ts'
import { createOutpatientModule, type OutpatientPort } from '../src/modules/outpatient/index.ts'
import { createPharmacyModule, type PharmacyPort } from '../src/modules/pharmacy/index.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'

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

function createStubInpatientPort(drgEnabled = false): {
  readonly port: InpatientPort
  readonly attachedCount: () => number
  readonly detachedCount: () => number
} {
  let attached = 0
  let detached = 0
  const port = createProxyStub<InpatientPort>('InpatientPort', {
    drgEnabled,
    attachEventBus: () => {
      attached += 1
    },
    detachEventBus: () => {
      detached += 1
    },
  })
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
  return [...tables].sort()
}

async function createReferenceDatabase(directory: string): Promise<string> {
  const referenceDatabasePath = join(directory, 'reference.sqlite')
  const artifact = JSON.stringify({
    schemaVersion: '1',
    concepts: [{
      id: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
      domain: 'diagnosis',
      system: 'urn:clinmesh:reference:nhsa-diagnosis',
      version: '2022',
      code: 'I10.x09',
      display: '合成真实目录高血压',
      status: 'active',
      sourceLocator: 'cn-health:nhc-icd10-clinical@2022.r4:diagnosis:12457',
    }],
    medicationProducts: syntheticNhsaMedicationProductSnapshot,
    services: syntheticNhcMedicalServiceSnapshot,
    valueSetEntries: syntheticWstValueSetSnapshot,
  })
  await writeFile(join(directory, 'reference.json'), artifact)
  await writeFile(
    join(directory, 'release.json'),
    JSON.stringify({
      releaseId: 'synthetic-clinical-2022',
      schemaVersion: '1',
      createdAt: '2026-08-28T00:00:00.000Z',
      sources: [{
        sourceId: 'synthetic-clinical',
        artifactPath: 'reference.json',
        acquisitionMethod: 'generated',
        checksum: createHash('sha256').update(artifact).digest('hex'),
        licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceUrl: 'https://example.test/clinical',
        upstreamVersion: '2022',
      }],
    }),
  )
  await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
  await runReferenceDatabaseCli([
    'import',
    '--database',
    referenceDatabasePath,
    '--manifest',
    join(directory, 'release.json'),
  ])
  return referenceDatabasePath
}

describe('M3.6 Inpatient module (modules/inpatient)', () => {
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

  it('enforces pure domain/, strict 18-table SQL ownership in infra/ only, zero cycles, zero drg-cn imports, and zero clinical HIS routes in app.ts', () => {
    const inpatientDir = resolve(SERVER_SRC_DIR, 'modules/inpatient')
    const files = globSync('**/*.ts', { cwd: inpatientDir })
      .map(item => item.replaceAll('\\', '/'))
      .sort()
    expect(files.length).toBeGreaterThanOrEqual(20)

    // 1. Pure domain/: no Hono, React, SQLite/Drizzle, node:fs, node:process, or process.env
    const domainFiles = files.filter(file => file.startsWith('domain/'))
    expect(domainFiles.length).toBeGreaterThanOrEqual(5)
    for (const rel of domainFiles) {
      const source = readFileSync(resolve(inpatientDir, rel), 'utf8')
      expect(source, `domain/${rel} must not import Hono`).not.toMatch(/from\s+['"]hono/)
      expect(source, `domain/${rel} must not import React`).not.toMatch(/from\s+['"]react/)
      expect(source, `domain/${rel} must not import SQLite/Drizzle`).not.toMatch(/better-sqlite3|drizzle-orm|infrastructure\/sqlite/)
      expect(source, `domain/${rel} must not touch node:fs/process`).not.toMatch(/node:fs|node:process|process\.env/)
    }

    // 2. Strict 18-table SQL ownership in infra/ ONLY
    const ownedTables = getTablesByOwner('inpatient')
    expect(ownedTables).toHaveLength(18)
    const ownedTableSet = new Set(ownedTables)

    for (const rel of files) {
      const source = readFileSync(resolve(inpatientDir, rel), 'utf8')
      const hasRawSql = /driver\.prepare\s*\(|driver\.exec\s*\(|better-sqlite3|drizzle-orm/u.test(source)
      if (rel.startsWith('infra/')) {
        const sqlTables = extractSqlTableIdentifiers(source)
        for (const table of sqlTables) {
          expect(ownedTableSet.has(table), `infra/${rel} references non-owned table "${table}"`).toBe(true)
        }
      } else {
        expect(hasRawSql, `${rel} must not execute raw SQL outside infra/`).toBe(false)
      }

      // 3. Zero reverse imports to legacy application/, zero drg-cn imports, zero `new InpatientXxx(this)` cycles
      expect(source, `${rel} must not import legacy application/`).not.toMatch(/from\s+['"][^'"]*\/application\/(?!inpatient-)/)
      expect(source, `${rel} must not import ../../application/`).not.toMatch(/from\s+['"]\.\.\/\.\.\/application\//)
      expect(source, `${rel} must have ZERO imports of modules/drg-cn`).not.toMatch(/from\s+['"][^'"]*drg-cn|import\s*\([^)]*drg-cn/)
      expect(source, `${rel} must have ZERO new InpatientXxx(this) circular wiring`).not.toMatch(/new\s+Inpatient\w+\(\s*this\s*[,)]/)

      // 4. Same-layer L2 -> L2 imports must target ONLY ../<mod>/ports.ts (never ../<mod>/index.ts)
      for (const l2Peer of ['billing', 'cds', 'diagnostics', 'pharmacy', 'outpatient']) {
        expect(source, `${rel} must import L2 peer ${l2Peer} via ports.ts only`).not.toMatch(
          new RegExp(`from\\s+['"][^'"]*modules\\/${l2Peer}\\/index\\.ts['"]|from\\s+['"]\\.\\.\\/(?:\\.\\.\\/)?${l2Peer}\\/index\\.ts['"]`),
        )
      }
    }

    // 5. Composition façade composition/inpatient-service.ts also has zero `new InpatientXxx(this)` cycles
    const legacyFacade = readFileSync(resolve(SERVER_SRC_DIR, 'composition/inpatient-service.ts'), 'utf8')
    expect(legacyFacade).not.toMatch(/new\s+Inpatient\w+\(\s*this\s*[,)]/)

    // 6. app.ts contains ZERO L1/L2/L3 clinical or simulation HIS routes (only /api/his/v1/command-receipts; disabled drg/* guard is derived from CLINMESH_MODULE_CATALOG)
    const appSource = readFileSync(resolve(SERVER_SRC_DIR, 'app.ts'), 'utf8')
    const appHisRoutes = [...appSource.matchAll(/app\.(?:get|post|put|delete|all)\(\s*['"](\/api\/his\/v1\/[^'"]+)['"]/g)]
      .map(match => match[1]!)
      .sort()
    expect(appHisRoutes).toEqual([
      '/api/his/v1/command-receipts',
    ])

    // 7. CANONICAL_MODULE_CATALOG reflects inpatient implementedInModuleHost: true & consistent dependsOn
    const catalogEntry = CANONICAL_MODULE_CATALOG.find(item => item.id === 'inpatient')
    expect(catalogEntry).toMatchObject({
      id: 'inpatient',
      layer: 2,
      tier: 'domain',
      implementedInModuleHost: true,
      dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing', 'outpatient'],
    })

    // 8. Full AST + SQL + Tarjan SCC boundary verification reports zero violations
    const report = verifyPackageBoundaries(resolve(SERVER_SRC_DIR, '../../..'))
    expect(report.errors).toEqual([])
  }, 30_000)

  it('evaluates pure Inpatient domain rules deterministically without DB or Hono', () => {
    expect(() => assertAdmissionBedActionAllowed('receive', 'registered')).not.toThrow()
    expect(() => assertAdmissionBedActionAllowed('receive', 'admitted')).toThrow(InpatientError)
    expect(() => assertAdmissionBedActionAllowed('move-bed', 'admitted')).not.toThrow()
    expect(() => assertAdmissionBedActionAllowed('move-bed', 'registered')).toThrow(InpatientError)

    expect(() => assertSwapBedsAllowed(
      { id: 'a', status: 'admitted', bedId: 'bed-1', wardId: 'ward-general' },
      { id: 'b', status: 'admitted', bedId: 'bed-2', wardId: 'ward-general' },
    )).not.toThrow()
    expect(() => assertSwapBedsAllowed(
      { id: 'a', status: 'admitted', bedId: 'bed-1', wardId: 'ward-general' },
      { id: 'a', status: 'admitted', bedId: 'bed-1', wardId: 'ward-general' },
    )).toThrow(InpatientError)

    expect(dischargeActionTransition('issue')).toEqual({
      fromStatus: 'admitted',
      toStatus: 'discharge-pending',
      requiredFinancialStatus: 'open',
    })
    expect(dischargeActionTransition('clear')).toEqual({
      fromStatus: 'departed',
      toStatus: 'cleared',
      requiredFinancialStatus: 'settled',
    })

    const activeDep = resolveActiveDepartureEvent([
      { id: 'e1', kind: 'depart', reason: '出区', bedId: 'b1', departureMethod: 'home', actorId: 'a', practitionerRoleId: 'r', virtualTime: '2026-08-25T10:00:00+08:00' },
      { id: 'e2', kind: 'recall', reason: '召回', bedId: 'b1', reversesEventId: 'e1', actorId: 'a', practitionerRoleId: 'r', virtualTime: '2026-08-25T11:00:00+08:00' },
      { id: 'e3', kind: 'depart', reason: '再次出区', bedId: 'b1', departureMethod: 'home', actorId: 'a', practitionerRoleId: 'r', virtualTime: '2026-08-25T12:00:00+08:00' },
    ])
    expect(activeDep?.id).toBe('e3')

    const midnights = enumerateShanghaiBusinessMidnights('2026-08-24T09:00:00+08:00', '2026-08-26T08:00:00+08:00')
    expect(midnights.map(item => item.businessDate)).toEqual(['2026-08-25', '2026-08-26'])

    expect(() => assertRecordNotArchived('open')).not.toThrow()
    expect(() => assertRecordNotArchived('archived')).toThrow(InpatientError)

    expect(() => assertIntraoperativeExplanationHasNoAmounts('本次按术中血管情况使用1枚支架')).not.toThrow()
    expect(() => assertIntraoperativeExplanationHasNoAmounts('费用增加 500 元')).toThrow(InpatientError)

    expect(parseArchivedDrgCode(null)).toBeNull()
    expect(parseArchivedDrgCode(JSON.stringify({ result: { drgCode: 'FM19' } }))).toBe('FM19')

    const bw = parseInpatientBirthWeightObservations([
      {
        resourceType: 'Observation',
        id: 'obs-bw-1',
        meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        status: 'final',
        code: { coding: [{ system: 'http://loinc.org', code: '8339-4' }] },
        valueQuantity: { value: 3.2, system: 'http://unitsofmeasure.org', code: 'kg' },
      },
    ])
    expect(bw.snapshot?.grams).toBe(3200)

    expect(materialReductions([{ id: 'u1', quantity: 2 }, { id: 'u2', quantity: 1 }], 1)).toEqual([
      { materialUseId: 'u2', quantity: 0 },
      { materialUseId: 'u1', quantity: 1 },
    ])
  })

  it('enforces ModuleHost dependency rules (7 dependencies), registers INPATIENT_PORT & 5 domain events, and detaches cleanly on shutdown', async () => {
    const identityMod = createIdentityModule({ identity: createProxyStub<IdentityPort>('IdentityPort') })
    const catalogMod = createHospitalCatalogModule({
      hospitalPackService: new HospitalPackService({
        referenceProvider: new SqliteReferenceProvider(),
      }),
    })
    const billingMod = createBillingModule({
      billing: createProxyStub<BillingPort>('BillingPort', {
        close: () => undefined,
      }),
    })
    const clinicalEvidenceMod = createClinicalEvidenceModule({
      clinicalEvidence: createProxyStub<ClinicalEvidencePort>('ClinicalEvidencePort', {
        externalEvidenceSource: createUnconnectedExternalEvidenceSourceProvider(),
        diseasePacks: { registry: { listEffective: () => [] } } as unknown as ClinicalEvidencePort['diseasePacks'],
        attachOutpatientSubjectResolver: () => undefined,
        attachInpatientSubjectResolver: () => undefined,
        attachExternalVisibleHistoryReader: () => undefined,
        attachExamScorer: () => undefined,
      }),
    })
    const cdsMod = createCdsModule({
      cds: createProxyStub<CdsPort>('CdsPort', {
        guidelineTopics: createProxyStub<CdsPort['guidelineTopics']>('CdsGuidelineTopicPort'),
      }),
    })
    const diagnosticsMod = createDiagnosticsModule({
      diagnostics: createProxyStub<DiagnosticsPort>('DiagnosticsPort', {
        attachEventBus: () => undefined,
        detachEventBus: () => undefined,
      }),
    })
    const pharmacyMod = createPharmacyModule({
      pharmacy: createProxyStub<PharmacyPort>('PharmacyPort', {
        attachEventBus: () => undefined,
        detachEventBus: () => undefined,
      }),
    })
    const outpatientMod = createOutpatientModule({
      outpatient: createProxyStub<OutpatientPort>('OutpatientPort', {
        attachEventBus: () => undefined,
        detachEventBus: () => undefined,
      }),
    })
    const inpatientStub = createStubInpatientPort(false)
    const inpatientMod = createInpatientModule({ inpatient: inpatientStub.port })

    // Omitting any required dependency must fail ModuleHost topological validation
    const deps = [
      { id: 'identity' as const, mod: identityMod },
      { id: 'hospital-catalog' as const, mod: catalogMod },
      { id: 'billing' as const, mod: billingMod },
      { id: 'clinical-evidence' as const, mod: clinicalEvidenceMod },
      { id: 'cds' as const, mod: cdsMod },
      { id: 'diagnostics' as const, mod: diagnosticsMod },
      { id: 'pharmacy' as const, mod: pharmacyMod },
      { id: 'outpatient' as const, mod: outpatientMod },
    ]
    for (const omitted of deps) {
      const subset = deps.filter(item => item.id !== omitted.id)
      await expect(ModuleHost.boot({
        modules: [...subset.map(item => item.mod), inpatientMod],
        enabledModules: [...subset.map(item => item.id), 'inpatient'],
      })).rejects.toThrow(ModuleGraphError)
    }

    // Booting with all required dependencies succeeds
    const hookDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    try {
      const host = await ModuleHost.boot({
        inTransactionHooks: new InTransactionHookRegistry({ database: hookDb }),
        modules: [identityMod, catalogMod, billingMod, clinicalEvidenceMod, cdsMod, diagnosticsMod, pharmacyMod, outpatientMod, inpatientMod],
        enabledModules: ['identity', 'hospital-catalog', 'billing', 'clinical-evidence', 'cds', 'diagnostics', 'pharmacy', 'outpatient', 'inpatient'],
      })

      expect(host.bootedModules).toEqual([
        'identity',
        'hospital-catalog',
        'billing',
        'clinical-evidence',
        'cds',
        'diagnostics',
        'pharmacy',
        'outpatient',
        'inpatient',
      ])
      expect(host.ports.resolve(INPATIENT_PORT)).toBe(inpatientStub.port)
      expect(inpatientStub.attachedCount()).toBe(1)
      expect(inpatientStub.detachedCount()).toBe(0)

      const registeredKinds = new Set(host.events.registeredKinds())
      for (const descriptor of INPATIENT_DOMAIN_EVENTS) {
        expect(registeredKinds.has(descriptor.kind)).toBe(true)
      }

      const health = await host.healthCheck()
      expect(health.ok).toBe(true)
      expect(health.checks['inpatient']).toMatchObject({
        ok: true,
        details: {
          ownedTableCount: 18,
          domainEventCount: 5,
          drgEnabled: false,
        },
      })

      await host.shutdown()
      expect(inpatientStub.detachedCount()).toBe(1)
    } finally {
      hookDb.close()
    }
  })

  it('executes full end-to-end HTTP inpatient journey via ModuleHost (referral -> admission -> bed -> diagnosis -> transfer -> surgery -> billing charges -> discharge -> settle -> record archive + outpatient history) and emits all 5 domain events', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-inpatient-e2e-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const referenceDatabasePath = await createReferenceDatabase(directory)

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'hospital.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      referenceDatabasePath,
      activeReferenceReleaseId: 'synthetic-clinical-2022',
      trustedOrigins: ['http://localhost'],
    })
    closeCallbacks.push(() => runtime.close())

    // 1. ModuleHost booted inpatient & DataGovernance profile lists it implemented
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
    expect(runtime.moduleHost.ports.resolve(INPATIENT_PORT)).toBe(runtime.inpatient)
    expect(runtime.inpatient.drgEnabled).toBe(true)

    // Subscribe to all 5 typed inpatient domain events
    const admissionEvents: InpatientAdmissionCreatedPayload[] = []
    const transferEvents: InpatientTransferCompletedPayload[] = []
    const surgeryEvents: InpatientSurgeryCompletedPayload[] = []
    const settledEvents: InpatientDischargeSettledPayload[] = []
    const archivedEvents: InpatientRecordArchivedPayload[] = []

    runtime.moduleHost.events.subscribe(INPATIENT_ADMISSION_CREATED_EVENT, (event) => {
      admissionEvents.push(event.payload)
    })
    runtime.moduleHost.events.subscribe(INPATIENT_TRANSFER_COMPLETED_EVENT, (event) => {
      transferEvents.push(event.payload)
    })
    runtime.moduleHost.events.subscribe(INPATIENT_SURGERY_COMPLETED_EVENT, (event) => {
      surgeryEvents.push(event.payload)
    })
    runtime.moduleHost.events.subscribe(INPATIENT_DISCHARGE_SETTLED_EVENT, (event) => {
      settledEvents.push(event.payload)
    })
    runtime.moduleHost.events.subscribe(INPATIENT_RECORD_ARCHIVED_EVENT, (event) => {
      archivedEvents.push(event.payload)
    })

    const login = async (name: string) => {
      const resp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('set-cookie')!.split(';', 1)[0]!
    }
    const postInput = (cookie: string, path: string, input: unknown, key = randomUUID()) =>
      runtime.app.request(path, {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify({ input }),
      })
    const getJson = (cookie: string, path: string) =>
      runtime.app.request(path, { headers: { cookie } })

    const admin = await login('admin')
    const registrar = await login('registrar')
    const triageNurse = await login('triage')
    const opDoctor = await login('doctor')
    const ipDoctor = await login('inpatient-doctor')
    const nurse = await login('ward-nurse')
    const cashier = await login('cashier')
    const coder = await login('medical-records')

    // Assembly profile reports inpatient implemented & booted
    const assemblyResp = await getJson(admin, '/api/assembly/v1/profile')
    expect(assemblyResp.status).toBe(200)
    const assembly = await assemblyResp.json() as {
      bootedModuleHostModules: string[]
      availableModules: Array<{ id: string; implementedInModuleHost: boolean }>
    }
    expect(assembly.bootedModuleHostModules).toContain('inpatient')
    expect(assembly.availableModules.find(m => m.id === 'inpatient')?.implementedInModuleHost).toBe(true)

    // 2. Register outpatient visit -> triage -> start first visit -> doctor issues inpatient referral
    const patientResp = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrar,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          name: '住院模块闭环患者',
          gender: 'male',
          birthDate: '1976-05-10',
          identifier: `SYN-${randomUUID()}`,
        },
      }),
    })
    expect(patientResp.status).toBe(200)
    const patient = (await patientResp.json() as { data: { patient: { id: string; versionId: string } } }).data.patient

    const regResp = await runtime.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: {
        cookie: registrar,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
        input: {
          patientId: patient.id,
          departmentId: 'department-general-medicine',
          locationId: 'location-outpatient',
          visitDate: '2026-08-24',
          visitTypeId: 'visit-general',
        },
      }),
    })
    expect(regResp.status).toBe(200)
    const regData = registrationResponseSchema.parse(await regResp.json()).data

    const triageResp = await runtime.app.request(`/api/his/v1/encounters/${regData.encounterId}/actions/record-triage`, {
      method: 'POST',
      headers: {
        cookie: triageNurse,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${regData.encounterId}`]: '1',
          [`Task/${regData.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 92, systolicMmHg: 158 },
          chiefComplaint: '血压持续升高待查',
          oxygenSaturationPct: 98,
          pulseBpm: 84,
          respirationBpm: 19,
          temperatureC: 36.8,
        },
      }),
    })
    expect(triageResp.status).toBe(200)
    const triageData = triageResponseSchema.parse(await triageResp.json()).data

    const startOpResp = await runtime.app.request(`/api/his/v1/encounters/${regData.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: {
        cookie: opDoctor,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${regData.encounterId}`]: triageData.encounterVersion,
          [`Task/${triageData.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    })
    expect(startOpResp.status).toBe(200)
    const startedVisit = startVisitResponseSchema.parse(await startOpResp.json()).data

    const referralResp = await postInput(opDoctor, '/api/his/v1/inpatient/referrals', {
      encounterId: regData.encounterId,
      encounterVersion: startedVisit.encounterVersion,
      wardId: 'ward-general',
      reason: '血压持续升高需住院进一步诊治',
    })
    expect(referralResp.status).toBe(200)
    const referral = inpatientReferralResponseSchema.parse(await referralResp.json()).data.referral

    // 3. Inpatient catalog & admission registration (+ idempotency replay check)
    const catalogResp = await getJson(registrar, '/api/his/v1/inpatient/catalog')
    expect(catalogResp.status).toBe(200)
    expect(inpatientCatalogSchema.parse(await catalogResp.json()).wards.length).toBeGreaterThanOrEqual(1)

    const registerKey = randomUUID()
    const registerBody = {
      expectedEpoch: 'epoch-1',
      patientId: patient.id,
      patientVersion: patient.versionId,
      admissionRoute: 'outpatient' as const,
      referralId: referral.id,
      wardId: 'ward-general',
      depositFen: 200_000,
    }
    const admitResp = await postInput(registrar, '/api/his/v1/inpatient/admissions', registerBody, registerKey)
    expect(admitResp.status).toBe(200)
    const admitted = inpatientCommandResponseSchema.parse(await admitResp.json()).data.admission
    expect(admissionEvents).toHaveLength(1)
    expect(admissionEvents[0]?.admissionId).toBe(admitted.id)

    // Replay same idempotency key -> ZERO duplicate event!
    const replayAdmitResp = await postInput(registrar, '/api/his/v1/inpatient/admissions', registerBody, registerKey)
    expect(replayAdmitResp.status).toBe(200)
    expect(admissionEvents).toHaveLength(1)

    const basePath = `/api/his/v1/inpatient/admissions/${admitted.id}`

    // 4. Receive into bed -> move bed
    const receiveResp = await postInput(nurse, `${basePath}/receive`, {
      encounterVersion: admitted.versionId,
      bedId: 'bed-general-1',
    })
    expect(receiveResp.status).toBe(200)
    let currentAdmission = inpatientCommandResponseSchema.parse(await receiveResp.json()).data.admission
    expect(currentAdmission.status).toBe('admitted')
    expect(currentAdmission.bedId).toBe('bed-general-1')

    const moveResp = await postInput(nurse, `${basePath}/move-bed`, {
      encounterVersion: currentAdmission.versionId,
      bedId: 'bed-general-2',
    })
    expect(moveResp.status).toBe(200)
    currentAdmission = inpatientCommandResponseSchema.parse(await moveResp.json()).data.admission
    expect(currentAdmission.bedId).toBe('bed-general-2')

    // 5. Confirm diagnosis via inpatient route (using official clinical ICD-10 reference code)
    const diagResp = await postInput(ipDoctor, `${basePath}/diagnoses/confirm`, {
      encounterVersion: currentAdmission.versionId,
      expectedRevision: 0,
      entries: [{
        role: 'primary',
        catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
        admissionCondition: '1',
        note: '住院明确高血压诊断',
      }],
    })
    expect(diagResp.status).toBe(200)
    const diagResult = inpatientFullClinicalResponseSchema.parse(await diagResp.json()).data
    expect(diagResult.diagnosis.revision).toBe(1)
    currentAdmission = inpatientDetailSchema.parse(await (await getJson(ipDoctor, basePath)).json()).admission

    // 6. Transfer to secondary ward -> emits inpatient.transfer.completed
    await addSecondaryInpatientWard(runtime)
    const reqTransferResp = await postInput(ipDoctor, `${basePath}/transfers/request`, {
      encounterVersion: currentAdmission.versionId,
      targetWardId: 'ward-surgery',
      reason: '专科手术评估转科',
    })
    expect(reqTransferResp.status).toBe(200)
    const transfer = inpatientTransferResponseSchema.parse(await reqTransferResp.json()).data.transfers[0]!

    const handoverResp = await postInput(nurse, `${basePath}/transfers/handover`, {
      encounterVersion: currentAdmission.versionId,
      transferId: transfer.id,
      expectedTransferVersion: transfer.version,
    })
    expect(handoverResp.status).toBe(200)
    const handedOver = inpatientTransferResponseSchema.parse(await handoverResp.json()).data.transfers[0]!

    for (const [cookie, role] of [[nurse, 'ward-nurse'], [ipDoctor, 'inpatient-doctor']] as const) {
      const switchResp = await runtime.app.request('/api/auth/role', {
        method: 'POST',
        headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ practitionerRoleId: `practitioner-role-${role}-surgery` }),
      })
      expect(switchResp.status).toBe(200)
    }

    const receiveTransferResp = await postInput(nurse, `${basePath}/transfers/receive`, {
      encounterVersion: currentAdmission.versionId,
      transferId: handedOver.id,
      expectedTransferVersion: handedOver.version,
      bedId: 'bed-surgery-1',
    })
    expect(receiveTransferResp.status).toBe(200)
    expect(transferEvents).toHaveLength(1)
    expect(transferEvents[0]).toMatchObject({
      admissionId: admitted.id,
      sourceWardId: 'ward-general',
      targetWardId: 'ward-surgery',
      bedId: 'bed-surgery-1',
    })

    currentAdmission = inpatientDetailSchema.parse(await (await getJson(ipDoctor, basePath)).json()).admission

    // 7. Surgery workflow (catalog -> request -> check-preop -> confirm-consent -> execute) -> emits inpatient.surgery.completed
    const surgCatResp = await getJson(ipDoctor, '/api/his/v1/inpatient/surgery-catalog')
    expect(surgCatResp.status).toBe(200)
    const surgCat = inpatientSurgeryCatalogSchema.parse(await surgCatResp.json())
    const procedure = surgCat.procedures[0]!
    const location = surgCat.locations[0]!
    const surgeon = surgCat.practitioners[0]!

    const reqSurgResp = await postInput(ipDoctor, `${basePath}/surgeries/request`, {
      encounterVersion: currentAdmission.versionId,
      surgeryType: 'elective',
      procedureId: procedure.id,
      catalogVersion: procedure.version,
      plannedFor: '2026-08-24T11:00:00+08:00',
      locationId: location.id,
      surgeonPractitionerId: surgeon.id,
      anesthesiaMethod: 'local-infiltration',
      preopOrderPolicy: 'continue-active',
      reason: '常规评估手术',
    })
    expect(reqSurgResp.status).toBe(200)
    let surgReq = inpatientSurgeryResponseSchema.parse(await reqSurgResp.json()).data.requests[0]!

    const preopResp = await postInput(nurse, `${basePath}/surgeries/check-preop`, {
      requestId: surgReq.id,
      expectedRequestVersion: surgReq.version,
      note: '术前核对完成',
    })
    expect(preopResp.status).toBe(200)
    surgReq = inpatientSurgeryResponseSchema.parse(await preopResp.json()).data.requests[0]!

    const consentResp = await postInput(ipDoctor, `${basePath}/surgeries/confirm-consent`, {
      requestId: surgReq.id,
      expectedRequestVersion: surgReq.version,
      expectedDiagnosisRevision: 1,
      signerRole: 'patient',
      signerName: '住院模块闭环患者',
      patientChoice: 'agree',
      note: '已充分告知手术风险',
    })
    expect(consentResp.status).toBe(200)
    surgReq = inpatientSurgeryResponseSchema.parse(await consentResp.json()).data.requests[0]!

    const execSurgResp = await postInput(ipDoctor, `${basePath}/surgeries/execute`, {
      requestId: surgReq.id,
      expectedRequestVersion: surgReq.version,
      procedureId: procedure.id,
      catalogVersion: procedure.version,
      note: '手术实施完成',
      materials: [],
    })
    expect(execSurgResp.status).toBe(200)
    const executedSurgery = inpatientSurgeryResponseSchema.parse(await execSurgResp.json()).data.executions[0]!
    expect(surgeryEvents).toHaveLength(1)
    expect(surgeryEvents[0]).toMatchObject({
      admissionId: admitted.id,
      requestId: surgReq.id,
      executionId: executedSurgery.id,
      executionStage: 'primary',
    })

    // 8. Verify charges route mounted in modules/billing/http/routes.ts
    const chargesResp = await getJson(cashier, `${basePath}/charges`)
    expect(chargesResp.status).toBe(200)
    const charges = inpatientChargesSchema.parse(await chargesResp.json())
    expect(charges.charges.length).toBeGreaterThanOrEqual(1)

    // 9. Discharge -> depart -> settlement preview -> settle -> clear (emits inpatient.discharge.settled)
    currentAdmission = inpatientDetailSchema.parse(await (await getJson(ipDoctor, basePath)).json()).admission
    const pciDischargeOverride = {
      acknowledgedAlerts: ['DISCHARGE_ANTIPLATELET_MISSING', 'DISCHARGE_STATIN_MISSING'] as const,
      note: '合成闭环验证核验',
      reasonCode: 'documented-contraindication' as const,
    }
    const issueDiscResp = await postInput(ipDoctor, `${basePath}/discharge/issue`, {
      encounterVersion: currentAdmission.versionId,
      reason: '病情好转出院',
      clinicalOverride: pciDischargeOverride,
    })
    expect(issueDiscResp.status).toBe(200)
    currentAdmission = inpatientDischargeResponseSchema.parse(await issueDiscResp.json()).data.admission

    const departResp = await postInput(nurse, `${basePath}/discharge/depart`, {
      encounterVersion: currentAdmission.versionId,
      reason: '办理离区',
      departureMethod: 'home',
    })
    expect(departResp.status).toBe(200)
    currentAdmission = inpatientDischargeResponseSchema.parse(await departResp.json()).data.admission

    const previewResp = await getJson(cashier, `${basePath}/discharge/preview`)
    expect(previewResp.status).toBe(200)
    const preview = inpatientSettlementPreviewSchema.parse(await previewResp.json())
    const settleResp = await postInput(cashier, `${basePath}/discharge/settle`, {
      encounterVersion: preview.encounterVersion,
      fingerprint: preview.fingerprint,
      expectedChargesFen: preview.chargesFen,
      expectedBalanceFen: preview.balanceFen,
    })
    expect(settleResp.status).toBe(200)
    inpatientSettlementResponseSchema.parse(await settleResp.json())
    expect(settledEvents).toHaveLength(1)
    expect(settledEvents[0]?.admissionId).toBe(admitted.id)

    currentAdmission = inpatientDetailSchema.parse(await (await getJson(nurse, basePath)).json()).admission
    const clearResp = await postInput(nurse, `${basePath}/discharge/clear`, {
      encounterVersion: currentAdmission.versionId,
      reason: '清床完成',
    })
    expect(clearResp.status).toBe(200)

    // 10. Medical record submit -> review -> archive (emits inpatient.record.archived & locks writes)
    const draftRecord = inpatientRecordSchema.parse(await (await getJson(ipDoctor, `${basePath}/record`)).json())
    const submitResp = await postInput(ipDoctor, `${basePath}/record/submit`, {
      expectedRevision: 0,
      expectedSourcesHash: draftRecord.sourcesHash,
      mainProcedureExecutionId: executedSurgery.id,
      clinicalOverride: pciDischargeOverride,
    })
    expect(submitResp.status).toBe(200)

    const reviewResp = await postInput(coder, `${basePath}/record/review`, {
      expectedRevision: 1,
      expectedSourcesHash: draftRecord.sourcesHash,
      outcome: 'approved',
    })
    expect(reviewResp.status).toBe(200)

    const archiveResp = await postInput(coder, `${basePath}/record/archive`, {
      expectedRevision: 1,
      expectedSourcesHash: draftRecord.sourcesHash,
    })
    expect(archiveResp.status).toBe(200)
    expect(archivedEvents).toHaveLength(1)
    expect(archivedEvents[0]).toMatchObject({
      admissionId: admitted.id,
      revision: 1,
      sourcesHash: draftRecord.sourcesHash,
    })

    // Archived record rejects further mutations with INPATIENT_RECORD_ARCHIVED
    currentAdmission = inpatientDetailSchema.parse(await (await getJson(ipDoctor, basePath)).json()).admission
    const blockedDiag = await postInput(ipDoctor, `${basePath}/diagnoses/confirm`, {
      encounterVersion: currentAdmission.versionId,
      expectedRevision: 1,
      entries: [{
        role: 'primary',
        catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
        admissionCondition: '1',
        note: '归档后尝试修改诊断',
      }],
    })
    expect(blockedDiag.status).toBe(409)
    expect((await blockedDiag.json() as { error: { code: string } }).error.code).toBe('INPATIENT_RECORD_ARCHIVED')

    // 11. Outpatient history lookup delegates cleanly to INPATIENT_PORT
    const opActor = await runtime.identity.resolveRequestActor(
      new Headers({ cookie: opDoctor }),
      'GET',
      '/api/his/v1/doctor/cases',
    )
    const historyItems = runtime.inpatient.listInpatientHistoryItems(opActor, patient.id)
    expect(historyItems).toHaveLength(1)
    expect(historyItems[0]?.entryId).toBe(`inpatient:${admitted.id}`)
    const historyDetail = runtime.inpatient.readInpatientHistoryDetail(opActor, patient.id, `inpatient:${admitted.id}`)
    expect(historyDetail?.record.diagnoses).toHaveLength(1)
    expect(historyDetail?.record.procedures).toHaveLength(1)
  })

  it('operates 100% cleanly when optional drg-cn module is disabled (zero crashes, archive freezes null DRG, request-reason returns unavailable)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-inpatient-nodrg-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const referenceDatabasePath = await createReferenceDatabase(directory)

    const options: CreateClinMeshRuntimeOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'hospital.sqlite'),
      demoPassword: password,
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'billing',
        'cds',
        'diagnostics',
        'pharmacy',
        'outpatient',
        'inpatient',
      ],
      migrationMode: 'apply',
      referenceDatabasePath,
      activeReferenceReleaseId: 'synthetic-clinical-2022',
      trustedOrigins: ['http://localhost'],
    }
    const runtime = await createClinMeshRuntime(options)
    closeCallbacks.push(() => runtime.close())

    expect(runtime.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'pharmacy',
      'outpatient',
      'inpatient',
      'case-simulation',
      'agent-runtime',
    ])
    expect(runtime.drgCn).toBeUndefined()
    expect(runtime.inpatient.drgEnabled).toBe(false)

    const archivedEvents: InpatientRecordArchivedPayload[] = []
    runtime.moduleHost.events.subscribe(INPATIENT_RECORD_ARCHIVED_EVENT, (event) => {
      archivedEvents.push(event.payload)
    })

    const login = async (name: string) => {
      const resp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('set-cookie')!.split(';', 1)[0]!
    }
    const postInput = (cookie: string, path: string, input: unknown) =>
      runtime.app.request(path, {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ input }),
      })
    const getJson = (cookie: string, path: string) =>
      runtime.app.request(path, { headers: { cookie } })

    const registrar = await login('registrar')
    const ipDoctor = await login('inpatient-doctor')
    const nurse = await login('ward-nurse')
    const cashier = await login('cashier')
    const coder = await login('medical-records')

    // Create patient -> admit -> receive
    const patientResp = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrar,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          name: '无DRG住院患者',
          gender: 'female',
          birthDate: '1985-03-12',
          identifier: `SYN-${randomUUID()}`,
        },
      }),
    })
    const patient = (await patientResp.json() as { data: { patient: { id: string; versionId: string } } }).data.patient
    const admitted = inpatientCommandResponseSchema.parse(
      await (await postInput(registrar, '/api/his/v1/inpatient/admissions', {
        expectedEpoch: 'epoch-1',
        patientId: patient.id,
        patientVersion: patient.versionId,
        admissionRoute: 'direct',
        wardId: 'ward-general',
        depositFen: 0,
      })).json(),
    ).data.admission
    const basePath = `/api/his/v1/inpatient/admissions/${admitted.id}`

    let current = inpatientCommandResponseSchema.parse(
      await (await postInput(nurse, `${basePath}/receive`, {
        encounterVersion: admitted.versionId,
        bedId: 'bed-general-1',
      })).json(),
    ).data.admission

    // DRG route returns 503 MODULE_DISABLED while surgery request-reason degrades cleanly to unavailable
    const drgDisabledResp = await getJson(ipDoctor, `${basePath}/drg/simulation`)
    expect(drgDisabledResp.status).toBe(503)
    expect((await drgDisabledResp.json() as { error: { code: string } }).error.code).toBe('MODULE_DISABLED')

    const reasonResp = await getJson(ipDoctor, `${basePath}/surgeries/request-reason`)
    expect(reasonResp.status).toBe(200)
    expect(inpatientSurgeryRequestReasonSchema.parse(await reasonResp.json()).status).toBe('unavailable')

    // Confirm diagnosis -> discharge -> depart -> settle -> clear -> submit -> review -> archive (with null DRG)
    expect((await postInput(ipDoctor, `${basePath}/diagnoses/confirm`, {
      encounterVersion: current.versionId,
      expectedRevision: 0,
      entries: [{
        role: 'primary',
        catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09',
        admissionCondition: '1',
        note: '无DRG住院明确诊断',
      }],
    })).status).toBe(200)
    current = inpatientDetailSchema.parse(await (await getJson(ipDoctor, basePath)).json()).admission

    current = inpatientDischargeResponseSchema.parse(
      await (await postInput(ipDoctor, `${basePath}/discharge/issue`, {
        encounterVersion: current.versionId,
        reason: '出院',
      })).json(),
    ).data.admission

    current = inpatientDischargeResponseSchema.parse(
      await (await postInput(nurse, `${basePath}/discharge/depart`, {
        encounterVersion: current.versionId,
        reason: '离区',
        departureMethod: 'home',
      })).json(),
    ).data.admission

    const preview = inpatientSettlementPreviewSchema.parse(
      await (await getJson(cashier, `${basePath}/discharge/preview`)).json(),
    )
    expect((await postInput(cashier, `${basePath}/discharge/settle`, {
      encounterVersion: preview.encounterVersion,
      fingerprint: preview.fingerprint,
      expectedChargesFen: preview.chargesFen,
      expectedBalanceFen: preview.balanceFen,
    })).status).toBe(200)

    current = inpatientDetailSchema.parse(await (await getJson(nurse, basePath)).json()).admission
    expect((await postInput(nurse, `${basePath}/discharge/clear`, {
      encounterVersion: current.versionId,
      reason: '清床',
    })).status).toBe(200)

    const draft = inpatientRecordSchema.parse(await (await getJson(ipDoctor, `${basePath}/record`)).json())
    expect((await postInput(ipDoctor, `${basePath}/record/submit`, {
      expectedRevision: 0,
      expectedSourcesHash: draft.sourcesHash,
      mainProcedureExecutionId: null,
    })).status).toBe(200)
    expect((await postInput(coder, `${basePath}/record/review`, {
      expectedRevision: 1,
      expectedSourcesHash: draft.sourcesHash,
      outcome: 'approved',
    })).status).toBe(200)
    const archiveResp = await postInput(coder, `${basePath}/record/archive`, {
      expectedRevision: 1,
      expectedSourcesHash: draft.sourcesHash,
    })
    expect(archiveResp.status).toBe(200)
    expect(archivedEvents).toHaveLength(1)
    expect(archivedEvents[0]?.hasFrozenDrg).toBe(false)

    const archivedDetail = inpatientDetailSchema.parse(await (await getJson(coder, basePath)).json()).admission
    expect(archivedDetail.recordStatus).toBe('archived')
    expect(archivedDetail.archivedDrgCode).toBeNull()
  })

  it('isolates throwing and rejecting subscribers in InpatientEventPublisher without unhandled rejections or blocking subsequent subscribers', async () => {
    const eventBus = new DomainEventBus()
    const publisher = new InpatientEventPublisher()
    publisher.attach(eventBus)

    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      const received: Array<{ payload: InpatientAdmissionCreatedPayload; workspaceId?: string; epoch?: string }> = []
      eventBus.subscribe(INPATIENT_ADMISSION_CREATED_EVENT, () => {
        throw new Error('Sync inpatient subscriber failure')
      })
      eventBus.subscribe(INPATIENT_ADMISSION_CREATED_EVENT, async () => {
        await Promise.resolve()
        throw new Error('Async inpatient subscriber failure')
      })
      eventBus.subscribe(INPATIENT_ADMISSION_CREATED_EVENT, (event) => {
        received.push({
          payload: event.payload,
          ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
          ...(event.epoch === undefined ? {} : { epoch: event.epoch }),
        })
      })

      const payload1: InpatientAdmissionCreatedPayload = {
        admissionId: 'adm-iso-1',
        patientId: 'pat-iso-1',
        inpatientNumber: 'IP-ISO-001',
        wardId: 'ward-general',
        organizationId: 'organization-clinmesh',
        admissionRoute: 'direct',
        referralId: null,
        registeredAt: '2026-08-24T09:00:00+08:00',
      }
      const payload2: InpatientAdmissionCreatedPayload = {
        ...payload1,
        admissionId: 'adm-iso-2',
      }

      publisher.publish(INPATIENT_ADMISSION_CREATED_EVENT, payload1, {
        workspaceId: 'ws-iso',
        epoch: 'epoch-1',
      })
      publisher.publishAll([
        {
          event: INPATIENT_ADMISSION_CREATED_EVENT,
          payload: payload2,
          meta: { workspaceId: 'ws-iso', epoch: 'epoch-2' },
        },
      ])
      // Also guard against payload validation rejection in fire-and-forget publish
      publisher.publish(
        INPATIENT_ADMISSION_CREATED_EVENT,
        { invalid: true } as unknown as InpatientAdmissionCreatedPayload,
        { workspaceId: 'ws-iso', epoch: 'epoch-3' },
      )

      await new Promise(resolveTimer => setTimeout(resolveTimer, 20))

      expect(received).toEqual([
        { payload: payload1, workspaceId: 'ws-iso', epoch: 'epoch-1' },
        { payload: payload2, workspaceId: 'ws-iso', epoch: 'epoch-2' },
      ])
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      publisher.detach()
    }
  })
})
