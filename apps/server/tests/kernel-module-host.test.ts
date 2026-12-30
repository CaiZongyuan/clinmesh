import { previsitModule } from '../src/modules/previsit/index.ts'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createApp } from '../src/app.ts'
import {
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_IDS,
  CommandExecutor,
  FatalModuleConfigurationError,
  FhirRepository,
  InTransactionHookError,
  InTransactionHookRegistry,
  MODULE_LAYER_MAP,
  ModuleDisabledError,
  ModuleGraphError,
  ModuleHost,
  ModuleLoaderError,
  OptionalModuleLoader,
  OutboxHandlerRegistry,
  OutboxHandlerRegistryError,
  PortRegistry,
  PortRegistryError,
  RuntimeAssemblyStore,
  SqliteUnitOfWork,
  VirtualBusinessClock,
  WorkspaceRepository,
  WorldModeBootError,
  applyMigrations,
  createDefaultRuntimeAssemblyProfile,
  createInTransactionHookToken,
  createLazyOptionalPortProxy,
  createPortToken,
  diffAssemblyChanges,
  getClinMeshModuleCatalogEntry,
  getTableOwner,
  getTableOwnership,
  getTablesByOwner,
  openClinMeshDatabase,
  parseActiveMigrationTables,
  replaceFileSync,
  runtimeAssemblyProfileSchema,
  validateAndSortModules,
  validateToggleOff,
  verifyTableOwnershipCoverage,
  type ClinMeshModuleId,
  type KernelStartupTask,
  type ModuleDefinition,
  type ModuleWorld,
  type RuntimeAssemblyProfile,
  type UnitOfWork,
} from '../src/kernel/index.ts'
import { agentMirageModule } from '../src/modules/agent-mirage/module.ts'
import { agentRuntimeModule } from '../src/modules/agent-runtime/module.ts'
import { billingModule } from '../src/modules/billing/module.ts'
import { caseSimulationModule } from '../src/modules/case-simulation/module.ts'
import { cdsModule } from '../src/modules/cds/module.ts'
import { collaborationCanvasModule } from '../src/modules/collaboration-canvas/module.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  type ClinicalEvidencePort,
} from '../src/modules/clinical-evidence/ports.ts'
import { clinicalEvidenceModule } from '../src/modules/clinical-evidence/module.ts'
import { longitudinalCareModule } from '../src/modules/longitudinal-care/index.ts'
import { clinicalProposalModule } from '../src/modules/clinical-proposal/module.ts'
import {
  CANONICAL_MODULE_CATALOG,
  assemblyProfileUpdateRequestSchema,
} from '../src/modules/data-governance/index.ts'
import { dataGovernanceModule } from '../src/modules/data-governance/module.ts'
import { diagnosticsModule } from '../src/modules/diagnostics/module.ts'
import { drgCnModule } from '../src/modules/drg-cn/module.ts'
import { fhirInteropModule } from '../src/modules/fhir-interop/module.ts'
import { hospitalCatalogModule } from '../src/modules/hospital-catalog/module.ts'
import { HOSPITAL_CATALOG_PORT, type HospitalCatalogPort } from '../src/modules/hospital-catalog/ports.ts'
import { identityModule } from '../src/modules/identity/module.ts'
import { imagingViewerModule } from '../src/modules/imaging-viewer/module.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/ports.ts'
import { inpatientModule } from '../src/modules/inpatient/module.ts'
import { lakehouseModule } from '../src/modules/lakehouse/module.ts'
import { medicalSpatialModule } from '../src/modules/medical-spatial/module.ts'
import { createOutpatientModule, outpatientModule } from '../src/modules/outpatient/module.ts'
import { remoteDistributionModule } from '../src/modules/remote-distribution/module.ts'
import type { OutpatientPort } from '../src/modules/outpatient/ports.ts'
import { pharmacyModule } from '../src/modules/pharmacy/module.ts'
import { voiceModule } from '../src/modules/voice/module.ts'
import { SERVER_MODULE_LAYER_MAP } from '../../../scripts/verify/verify-package-boundaries.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'clinmesh-kernel-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('table-ownership manifest', () => {
  it('covers 100% of active migration tables and matches live SQLite sqlite_schema', () => {
    const coverage = verifyTableOwnershipCoverage()
    expect(coverage.ok).toBe(true)
    expect(coverage.unownedTables).toEqual([])
    expect(coverage.phantomTables).toEqual([])
    expect(coverage.runtimeTables).toEqual(['schema_migration'])
    expect(coverage.activeTables.length).toBeGreaterThan(200)

    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    try {
      applyMigrations(db)
      const liveTables = (db.driver.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name
      `).all() as Array<{ name: string }>).map(row => row.name)

      expect(liveTables).toEqual(
        [...coverage.activeTables, 'schema_migration'].toSorted(),
      )
    } finally {
      db.close()
    }
  })

  it('resolves exact table owners including all 19 reconciled owners, drg-cn sub-capability, runtime tables, and pi_* prefix', () => {
    expect(getTableOwner('workspace')).toBe('kernel')
    expect(getTableOwner('scenario_epoch_state')).toBe('kernel')
    expect(getTableOwner('schema_migration')).toBe('kernel')
    expect(getTableOwner('USER')).toBe('identity')
    expect(getTableOwner('outpatient_case')).toBe('outpatient')
    expect(getTableOwner('inpatient_admission')).toBe('inpatient')
    expect(getTableOwner('laboratory_request')).toBe('diagnostics')
    expect(getTableOwner('prescription')).toBe('pharmacy')
    expect(getTableOwner('charge_record')).toBe('billing')
    expect(getTableOwner('clinical_risk_assessment')).toBe('cds')
    expect(getTableOwner('synthetic_case_truth')).toBe('case-simulation')
    expect(getTableOwner('agent_artifacts')).toBe('agent-runtime')
    for (const retiredTable of [
      'agent_page_context',
      'agent_tool_call',
      'agent_proposal',
      'agent_review_decision',
    ]) {
      expect(getTableOwner(retiredTable)).toBeUndefined()
      expect(getTablesByOwner('agent-runtime')).not.toContain(retiredTable)
    }
    for (const retiredAudioTable of [
      'clinical_document_agent_content',
      'consultation_history_addition',
      'consultation_history_addition_batch',
      'consultation_recording',
      'consultation_recording_batch',
      'consultation_recording_candidate_failure',
      'consultation_recording_job',
      'consultation_recording_source',
      'consultation_recording_verification',
    ]) {
      expect(getTableOwner(retiredAudioTable)).toBeUndefined()
      expect(getTablesByOwner('outpatient')).not.toContain(retiredAudioTable)
    }
    expect(getTableOwner('nonexistent_table_xyz')).toBeUndefined()

    // Reconciled table ownership assignments
    expect(getTableOwner('inpatient_surgery_material')).toBe('hospital-catalog')

    for (const table of [
      'inpatient_investigation',
      'inpatient_angiography_report',
      'inpatient_postoperative_investigation',
    ]) {
      expect(getTableOwner(table)).toBe('diagnostics')
    }

    for (const table of [
      'inpatient_order',
      'inpatient_order_verification',
      'inpatient_execution',
      'inpatient_dispense',
      'inpatient_surgery_medication',
      'inpatient_postoperative_order',
    ]) {
      expect(getTableOwner(table)).toBe('pharmacy')
    }

    for (const table of [
      'inpatient_material_reservation',
      'inpatient_material_estimate',
      'inpatient_material_plan_confirmation',
    ]) {
      expect(getTableOwner(table)).toBe('billing')
    }

    for (const table of [
      'clinical_document_quality',
      'clinical_document_quality_review',
      'doctor_consideration_disposition',
    ]) {
      expect(getTableOwner(table)).toBe('outpatient')
    }
    for (const table of [
      'doctor_recommendation_state',
      'doctor_recommendation_execution',
      'doctor_recommendation_execution_plan',
      'doctor_recommendation_execution_unit',
      'doctor_recommendation_execution_continue',
    ]) expect(getTableOwner(table)).toBeUndefined()

    expect(getTablesByOwner('clinical-evidence')).toEqual([
      'clinical_fact_verification',
      'clinical_finding_link',
      'clinical_reported_fact',
      'disease_pack_activation_override',
      'disease_pack_enablement',
      'disease_pack_exit_state',
      'disease_pack_registry_activation',
      'disease_pack_stage_audit',
      'disease_pack_version',
      'external_report_receipt',
      'local_ingestion_batch',
      'local_ingestion_quarantine',
      'local_ingestion_record',
      'patient_document',
      'patient_pack_binding',
      'visit_fact_snapshot',
    ])

    expect(getTablesByOwner('cds')).toEqual([
      'bedside_questionnaire_answers',
      'clinical_prompt_card_dismissal',
      'clinical_prompt_card_snapshot',
      'clinical_prompt_safety_block_audit',
      'clinical_quality_override',
      'clinical_risk_assessment',
      'inpatient_guideline_advice',
      'outpatient_advice_revision',
      'outpatient_advice_run',
    ])

    const drgOwnership = getTableOwnership('inpatient_drg_review')
    expect(drgOwnership).toEqual({ owner: 'billing', subModule: 'drg-cn' })

    const drgTables = getTablesByOwner('billing', { subModule: 'drg-cn' })
    expect(drgTables).toContain('inpatient_drg_review')
    expect(drgTables).toContain('inpatient_drg_payer_review')
    expect(drgTables).toContain('inpatient_drg_explanation')
    expect(drgTables.length).toBe(9)

    const piOwnership = getTableOwnership('pi_durable_checkpoints')
    expect(piOwnership).toEqual({
      owner: 'agent-runtime',
      subModule: 'pi-durable',
      runtimeCreated: true,
    })
    expect(getTableOwner('pi_runs')).toBe('agent-runtime')
  })

  it('parses CREATE TABLE, DROP TABLE, ALTER TABLE RENAME TO, temp tables, and comments accurately', () => {
    const dir = makeTempDir('clinmesh-sql-parse-')
    writeFileSync(join(dir, '0000_init.sql'), `
      -- CREATE TABLE ignored_in_comment (id TEXT);
      /* DROP TABLE also_ignored; */
      CREATE TABLE alpha (id TEXT PRIMARY KEY, note TEXT DEFAULT 'a; CREATE TABLE fake (x TEXT);') STRICT;
      CREATE TEMP TABLE scratch_only (id TEXT);
      CREATE TABLE "beta_v1" (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE doomed (id TEXT PRIMARY KEY) STRICT;
    `, 'utf8')
    writeFileSync(join(dir, '0001_evolve.sql'), `
      DROP TABLE IF EXISTS doomed;
      ALTER TABLE beta_v1 RENAME TO beta;
      CREATE TABLE IF NOT EXISTS main.gamma (id TEXT PRIMARY KEY) STRICT;
    `, 'utf8')
    // Non-matching filenames (underscores in slug) must be ignored like database.ts does.
    writeFileSync(join(dir, '0002_bad_underscore.sql'), 'CREATE TABLE ignored_file (id TEXT);', 'utf8')

    expect(parseActiveMigrationTables(dir)).toEqual(['alpha', 'beta', 'gamma'])
  })
})

describe('SqliteUnitOfWork and PortRegistry', () => {
  it('uses SAVEPOINT for nested transactions so caught inner errors roll back only inner writes', () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    try {
      applyMigrations(db)
      const uow = new SqliteUnitOfWork({ database: db })

      expect(uow.inTransaction()).toBe(false)
      const result = uow.runInTransaction(() => {
        expect(uow.inTransaction()).toBe(true)
        db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('outer-before', '1')

        // Nested savepoint commits cleanly.
        uow.runInTransaction(() => {
          db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('inner-ok', '2')
        })

        // Nested savepoint throws -> caught by outer -> inner writes MUST roll back while outer stays active.
        let caughtMessage = ''
        try {
          uow.runInTransaction(() => {
            db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('inner-aborted', '3')
            throw new Error('inner failure')
          })
        } catch (error) {
          caughtMessage = (error as Error).message
        }
        expect(caughtMessage).toBe('inner failure')
        expect(uow.inTransaction()).toBe(true)

        db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('outer-after', '4')
        return 'committed'
      })

      expect(result).toBe('committed')
      expect(uow.inTransaction()).toBe(false)

      // Outer uncaught throw rolls back entire outer transaction.
      expect(() => uow.runInTransaction(() => {
        db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('outer-aborted', '5')
        throw new Error('outer failure')
      })).toThrow('outer failure')
      expect(uow.inTransaction()).toBe(false)

      const keys = (db.driver.prepare(`
        SELECT key FROM runtime_metadata
        WHERE key IN ('outer-before', 'inner-ok', 'inner-aborted', 'outer-after', 'outer-aborted')
        ORDER BY key
      `).all() as Array<{ key: string }>).map(row => row.key)
      expect(keys).toEqual(['inner-ok', 'outer-after', 'outer-before'])
    } finally {
      db.close()
    }
  })

  it('rejects Promise/thenable returns from runInTransaction and rolls back writes before throwing', () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    try {
      applyMigrations(db)
      const uow = new SqliteUnitOfWork({ database: db })

      // Compile-time guard: async callback is rejected by TypeScript.
      if (false as boolean) {
        // @ts-expect-error runInTransaction forbids async/Promise callbacks
        uow.runInTransaction(async () => 'forbidden')
      }

      // Runtime guard on outer transaction: rolls back write before throwing.
      const asyncCallback = (() => {
        db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('async-outer', 'bad')
        return Promise.resolve('nope')
      }) as unknown as () => string

      expect(() => uow.runInTransaction(asyncCallback)).toThrow(/synchronous callback/)
      expect(uow.inTransaction()).toBe(false)

      // Runtime guard on nested SAVEPOINT: rolls back inner write while keeping outer intact.
      uow.runInTransaction(() => {
        db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('sync-outer', 'good')
        const thenProp = ['th', 'en'].join('')
        const nestedThenable = (() => {
          db.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?)').run('async-inner', 'bad')
          return { [thenProp]: () => undefined }
        }) as unknown as () => string
        expect(() => uow.runInTransaction(nestedThenable)).toThrow(/synchronous callback/)
      })

      const keys = (db.driver.prepare(`
        SELECT key FROM runtime_metadata
        WHERE key IN ('async-outer', 'sync-outer', 'async-inner')
        ORDER BY key
      `).all() as Array<{ key: string }>).map(row => row.key)
      expect(keys).toEqual(['sync-outer'])
    } finally {
      db.close()
    }
  })

  it('registers, resolves, lists, and unregisters typed ports while preventing duplicates', () => {
    interface BillingPort { calculateTotal(items: number[]): number }
    const billingPort = createPortToken<BillingPort>('billing.calculator', {
      owner: 'billing',
      description: 'Calculates charge totals in fen',
    })
    const optionalPort = createPortToken<{ enabled: boolean }>('voice.status', { owner: 'voice' })

    const registry = new PortRegistry()
    expect(registry.tryResolve(optionalPort)).toBeUndefined()
    expect(() => registry.resolve(billingPort)).toThrow(PortRegistryError)

    registry.register(billingPort, {
      calculateTotal: items => items.reduce((sum, item) => sum + item, 0),
    }, { providerModuleId: 'billing' })

    expect(registry.has(billingPort)).toBe(true)
    expect(registry.resolve(billingPort).calculateTotal([100, 250])).toBe(350)
    expect(registry.listRegistered()).toEqual([
      {
        id: 'billing.calculator',
        owner: 'billing',
        providerModuleId: 'billing',
        description: 'Calculates charge totals in fen',
      },
    ])

    expect(() => registry.register(billingPort, { calculateTotal: () => 0 })).toThrow(PortRegistryError)
    expect(registry.unregisterByModule('billing')).toBe(1)
    expect(registry.has(billingPort)).toBe(false)
  })
})

describe('OutboxHandlerRegistry and retired DomainEventBus', () => {
  it('verifies zero-subscriber DomainEventBus is deleted and OutboxHandlerRegistry enforces missing-consumer policies', () => {
    const eventBusPath = resolve(fileURLToPath(new URL('../src/kernel/event-bus.ts', import.meta.url)))
    expect(() => readFileSync(eventBusPath, 'utf8')).toThrow()

    const registry = new OutboxHandlerRegistry()
    registry.declareMissingConsumerPolicy({
      kind: 'diagnostics.lab.reported',
      ownerModuleId: 'diagnostics',
      consumerModuleId: 'case-simulation',
      strategy: 'ack-and-audit-ignored',
      reason: 'Simulator disabled in slice',
    })
    expect(registry.getMissingConsumerPolicy('diagnostics.lab.reported')?.strategy).toBe('ack-and-audit-ignored')
    expect(() => registry.declareMissingConsumerPolicy({
      kind: 'diagnostics.lab.reported',
      ownerModuleId: 'diagnostics',
      consumerModuleId: 'case-simulation',
      strategy: 'route-to-external-port',
      externalPortKey: 'service-request-feed',
      reason: 'Conflicting strategy must fail closed',
    })).toThrow(OutboxHandlerRegistryError)
  })

  it('registers typed outbox handlers, rejects duplicates, and dispatches persisted outbox rows', async () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    try {
      applyMigrations(db)
      const fixedNow = () => new Date('2026-12-01T10:05:00.000Z')
      const uow = new SqliteUnitOfWork({ database: db, now: fixedNow })
      uow.workspaces.install({
        workspaceId: 'ws-kernel',
        epoch: 'epoch-1',
        scenarioId: 'scenario-1',
        scenarioRunId: 'run-1',
        workspaceName: 'Kernel Test Workspace',
      })

      const registry = new OutboxHandlerRegistry()
      const handledPayloads: Array<{ requestId: string; priority: number }> = []

      registry.register({
        kind: 'lab.simulate',
        ownerModuleId: 'case-simulation',
        schema: z.object({ requestId: z.string().min(1), priority: z.number().int() }),
        handler: async (input) => {
          handledPayloads.push(input.payload)
          return { status: 'completed' }
        },
      })

      expect(() => registry.register({
        kind: 'lab.simulate',
        schema: z.unknown(),
        handler: async () => ({ status: 'completed' }),
      })).toThrow(OutboxHandlerRegistryError)

      uow.commands.execute(
        {
          context: {
            workspaceId: 'ws-kernel',
            epoch: 'epoch-1',
            actorId: 'actor-doc',
            roleCode: 'outpatient-doctor',
            scenarioRunId: 'run-1',
          },
          dataSchema: z.object({ queued: z.boolean() }),
          expectedVersions: {},
          idempotencyKey: 'idem-outbox-1',
          input: { requestId: 'lab-100' },
          operation: 'test.queue-lab',
        },
        (tx) => {
          tx.enqueue({
            kind: 'lab.simulate',
            dedupKey: 'lab-100',
            payload: { requestId: 'lab-100', priority: 1 },
          })
          return { data: { queued: true }, effects: [] }
        },
      )

      const dispatcher = registry.createDispatcher(db, {
        leaseDurationMs: 30_000,
        leaseOwner: 'test-worker',
        now: fixedNow,
      })

      const dispatched = await dispatcher.dispatchOnce()
      expect(dispatched?.status).toBe('completed')
      expect(handledPayloads).toEqual([{ requestId: 'lab-100', priority: 1 }])

      // Direct handler invocation rejects schema-invalid payload.
      const handler = registry.getHandler('lab.simulate')!
      await expect(handler({
        attempt: 1,
        correlationId: 'corr-1',
        epoch: 'epoch-1',
        eventId: 'ev-1',
        payload: { requestId: 123 },
        scenarioRunId: 'run-1',
        workspaceId: 'ws-kernel',
      })).rejects.toThrow(OutboxHandlerRegistryError)

      expect(registry.unregisterByModule('case-simulation')).toBe(1)
      expect(registry.listKinds()).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('RuntimeAssemblyStore, replaceFileSync, and diffAssemblyChanges', () => {
  it('validates module IDs strictly against clinMeshModuleIdSchema and supports activatedPacks.environmentBundle', () => {
    const valid = createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing'],
      activatedPacks: {
        environmentBundle: 'bundle-cardiology-v1',
        hospitalConfig: 'hosp-v1',
      },
      lastKnownGood: {
        enabledModules: ['identity'],
        verifiedAt: '2026-12-01T11:00:00.000Z',
      },
      lastBootRollback: {
        failedModuleId: 'agent-mirage',
        reason: 'mount failed',
        rolledBackAt: '2026-12-01T11:01:00.000Z',
        attemptedModules: ['identity', 'agent-mirage'],
      },
      now: () => new Date('2026-12-01T11:01:00.000Z'),
    })
    expect(valid.schemaVersion).toBe(2)
    expect(valid.activatedPacks.environmentBundle).toBe('bundle-cardiology-v1')

    // Unknown or blank module IDs MUST fail schema validation in every module ID slot.
    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      enabledModules: ['identity', 'rogue-plugin'],
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      lastKnownGood: { enabledModules: ['not-a-module'], verifiedAt: '2026-12-01T11:00:00.000Z' },
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      lastBootRollback: {
        failedModuleId: 'unknown-mod',
        reason: 'bad',
        rolledBackAt: '2026-12-01T11:01:00.000Z',
        attemptedModules: ['identity'],
      },
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      lastBootRollback: {
        failedModuleId: 'voice',
        reason: 'bad',
        rolledBackAt: '2026-12-01T11:01:00.000Z',
        attemptedModules: ['identity', ''],
      },
    })).toThrow()

    // Whitespace-only strings in activatedPacks fields and lastBootRollback.reason MUST be rejected.
    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      activatedPacks: { hospitalConfig: '   ' },
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      activatedPacks: { environmentBundle: '\t\n' },
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      activatedPacks: { casePacks: ['valid-pack', '   '] },
    })).toThrow()

    expect(() => runtimeAssemblyProfileSchema.parse({
      ...valid,
      lastBootRollback: {
        failedModuleId: 'voice',
        reason: '   ',
        rolledBackAt: '2026-12-01T11:01:00.000Z',
        attemptedModules: ['identity'],
      },
    })).toThrow()
  })

  it('atomically persists and reloads Zod-validated profiles without leaving temp files', () => {
    const dir = makeTempDir('clinmesh-assembly-')
    const filePath = join(dir, 'nested', 'runtime-assembly.json')
    const store = new RuntimeAssemblyStore({
      filePath,
      now: () => new Date('2026-12-01T11:00:00.000Z'),
    })

    expect(store.exists()).toBe(false)
    expect(store.read()).toBeUndefined()

    const initial = createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'hospital-catalog'],
      now: () => new Date('2026-12-01T11:00:00.000Z'),
    })
    store.write(initial)

    expect(store.exists()).toBe(true)
    expect(store.read()).toEqual(initial)

    const updated = store.update(current => ({
      ...current,
      activatedPacks: {
        environmentBundle: 'bundle-default-v1',
        hospitalConfig: 'hospital-pack-beijing-v1',
        casePacks: ['acs-golden-v1'],
      },
      updatedAt: '2026-12-01T11:05:00.000Z',
    }))
    expect(store.read()).toEqual(updated)

    // Verify no leftover temp files in directory.
    expect(readdirSync(join(dir, 'nested'))).toEqual(['runtime-assembly.json'])

    // Corrupt JSON fails schema validation cleanly.
    writeFileSync(filePath, JSON.stringify({ schemaVersion: 99, enabledModules: [] }), 'utf8')
    expect(() => store.read()).toThrow()
  })

  it('retries replaceFileSync on Windows EBUSY/EPERM locks and isolates post-copy temp cleanup errors', () => {
    const dir = makeTempDir('clinmesh-replace-')
    const tempPath = join(dir, 'profile.tmp')
    const targetPath = join(dir, 'profile.json')
    writeFileSync(tempPath, '{"ok":true}\n', 'utf8')

    // Case 1: transient EBUSY then EPERM, succeeds on attempt 3 via renameSync.
    let renameCalls = 0
    const sleeps: number[] = []
    replaceFileSync(tempPath, targetPath, {
      maxRenameAttempts: 4,
      baseRetryDelayMs: 5,
      sleep: ms => sleeps.push(ms),
      rename: (from, to) => {
        renameCalls += 1
        if (renameCalls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        if (renameCalls === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' })
        writeFileSync(to, readFileSync(from, 'utf8'), 'utf8')
        rmSync(from, { force: true })
      },
    })
    expect(renameCalls).toBe(3)
    expect(sleeps).toEqual([5, 10])
    expect(readFileSync(targetPath, 'utf8')).toBe('{"ok":true}\n')

    // Case 2: rename stays locked with EACCES -> falls back to copy and ignores post-copy rmSync error.
    writeFileSync(tempPath, '{"fallback":true}\n', 'utf8')
    let copyCalled = false
    let removeCalled = false
    expect(() => replaceFileSync(tempPath, targetPath, {
      maxRenameAttempts: 2,
      baseRetryDelayMs: 1,
      sleep: () => undefined,
      rename: () => {
        throw Object.assign(new Error('access denied'), { code: 'EACCES' })
      },
      copy: (from, to) => {
        copyCalled = true
        writeFileSync(to, readFileSync(from, 'utf8'), 'utf8')
      },
      remove: () => {
        removeCalled = true
        throw Object.assign(new Error('antivirus lock'), { code: 'EBUSY' })
      },
    })).not.toThrow()
    expect(copyCalled).toBe(true)
    expect(removeCalled).toBe(true)
    expect(readFileSync(targetPath, 'utf8')).toBe('{"fallback":true}\n')
  })

  it('classifies code module changes as requiresRestart and pack/environmentBundle changes as hotApplicableOnNewEpoch', () => {
    const base: RuntimeAssemblyProfile = createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing'],
      activatedPacks: {
        environmentBundle: 'bundle-v1',
        hospitalConfig: 'hosp-v1',
        reference: 'ref-v1',
        casePacks: ['case-a', 'case-b'],
      },
      now: () => new Date('2026-12-01T11:00:00.000Z'),
    })

    // Identical sets (even reordered) produce zero changes.
    const reordered: RuntimeAssemblyProfile = {
      ...base,
      enabledModules: ['billing', 'identity'],
      activatedPacks: {
        ...base.activatedPacks,
        casePacks: ['case-b', 'case-a'],
      },
    }
    expect(diffAssemblyChanges(base, reordered)).toEqual({
      hasChanges: false,
      requiresRestart: false,
      hotApplicableOnNewEpoch: false,
      addedModules: [],
      removedModules: [],
      packChanges: [],
    })

    // Data pack only change (including environmentBundle) -> hotApplicableOnNewEpoch without restart.
    const packOnly: RuntimeAssemblyProfile = {
      ...base,
      activatedPacks: {
        ...base.activatedPacks,
        environmentBundle: 'bundle-v2',
        hospitalConfig: 'hosp-v2',
        casePacks: ['case-a', 'case-c'],
      },
    }
    const packDiff = diffAssemblyChanges(base, packOnly)
    expect(packDiff.hasChanges).toBe(true)
    expect(packDiff.requiresRestart).toBe(false)
    expect(packDiff.hotApplicableOnNewEpoch).toBe(true)
    expect(packDiff.packChanges.map(c => c.slot)).toEqual(['environmentBundle', 'hospitalConfig', 'casePacks'])

    // Code module only change -> requiresRestart, not hot-applicable.
    const moduleOnly: RuntimeAssemblyProfile = {
      ...base,
      enabledModules: ['identity', 'billing', 'drg-cn'],
    }
    const moduleDiff = diffAssemblyChanges(base, moduleOnly)
    expect(moduleDiff.hasChanges).toBe(true)
    expect(moduleDiff.requiresRestart).toBe(true)
    expect(moduleDiff.hotApplicableOnNewEpoch).toBe(false)
    expect(moduleDiff.addedModules).toEqual(['drg-cn'])
    expect(moduleDiff.removedModules).toEqual([])

    // Mixed change -> both tracks flagged.
    const mixed: RuntimeAssemblyProfile = {
      ...base,
      enabledModules: ['identity'],
      activatedPacks: {
        ...base.activatedPacks,
        knowledge: 'guideline-v2',
      },
    }
    const mixedDiff = diffAssemblyChanges(base, mixed)
    expect(mixedDiff.requiresRestart).toBe(true)
    expect(mixedDiff.hotApplicableOnNewEpoch).toBe(true)
    expect(mixedDiff.removedModules).toEqual(['billing'])
    expect(mixedDiff.packChanges.map(c => c.slot)).toEqual(['knowledge'])
  })
})

function stubModule(
  id: ClinMeshModuleId,
  options: {
    tier?: 'core' | 'domain' | 'optional'
    worlds?: readonly ModuleWorld[]
    requires?: readonly ClinMeshModuleId[]
    optionalConsumes?: readonly ClinMeshModuleId[]
    layer?: 1 | 2 | 3 | 4
    ownedTables?: readonly string[]
    providesPorts?: ModuleDefinition['providesPorts']
    consumesPorts?: ModuleDefinition['consumesPorts']
    publishesHooks?: ModuleDefinition['publishesHooks']
    subscribesHooks?: ModuleDefinition['subscribesHooks']
    register?: ModuleDefinition['register']
    link?: ModuleDefinition['link']
    start?: ModuleDefinition['start']
    stop?: ModuleDefinition['stop']
    close?: ModuleDefinition['close']
  } = {},
): ModuleDefinition {
  return {
    id,
    layer: options.layer ?? MODULE_LAYER_MAP[id],
    tier: options.tier ?? 'domain',
    worlds: options.worlds ?? getClinMeshModuleCatalogEntry(id).worlds,
    requires: options.requires ?? [],
    ...(options.optionalConsumes === undefined ? {} : { optionalConsumes: options.optionalConsumes }),
    ...(options.ownedTables === undefined ? {} : { ownedTables: options.ownedTables }),
    ...(options.providesPorts === undefined ? {} : { providesPorts: options.providesPorts }),
    ...(options.consumesPorts === undefined ? {} : { consumesPorts: options.consumesPorts }),
    ...(options.publishesHooks === undefined ? {} : { publishesHooks: options.publishesHooks }),
    ...(options.subscribesHooks === undefined ? {} : { subscribesHooks: options.subscribesHooks }),
    register: options.register ?? (() => undefined),
    ...(options.link === undefined ? {} : { link: options.link }),
    ...(options.start === undefined ? {} : { start: options.start }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
    ...(options.close === undefined ? {} : { close: options.close }),
  }
}

describe('validateAndSortModules and validateToggleOff', () => {
  it('keeps MODULE_LAYER_MAP aligned 100% with verify-package-boundaries SERVER_MODULE_LAYER_MAP', () => {
    expect(Object.keys(SERVER_MODULE_LAYER_MAP).toSorted()).toEqual([...CLINMESH_MODULE_IDS].toSorted())
    for (const id of CLINMESH_MODULE_IDS) {
      expect(SERVER_MODULE_LAYER_MAP[id]).toBe(MODULE_LAYER_MAP[id])
    }
  })

  it('sorts modules topologically and validates canonical layers and ownedTables', () => {
    const definitions: ModuleDefinition[] = [
      stubModule('agent-mirage', { tier: 'optional', requires: ['case-simulation', 'agent-runtime'] }),
      stubModule('agent-runtime', { tier: 'domain', requires: ['outpatient'], ownedTables: ['agent_artifacts'] }),
      stubModule('case-simulation', { tier: 'domain', requires: ['outpatient'], ownedTables: ['synthetic_case_truth'] }),
      stubModule('outpatient', { tier: 'domain', requires: ['identity', 'billing'], ownedTables: ['outpatient_case'] }),
      stubModule('drg-cn', { tier: 'optional', requires: ['billing'], ownedTables: ['inpatient_drg_review'] }),
      stubModule('billing', { tier: 'domain', requires: ['identity'], ownedTables: ['charge_record'] }),
      stubModule('identity', { tier: 'core', requires: [], ownedTables: ['user'] }),
    ]

    const sorted = validateAndSortModules(definitions, [
      'agent-mirage',
      'agent-runtime',
      'case-simulation',
      'outpatient',
      'drg-cn',
      'billing',
      'identity',
    ])

    expect(sorted.map(mod => mod.id)).toEqual([
      'identity',
      'billing',
      'drg-cn',
      'outpatient',
      'case-simulation',
      'agent-runtime',
      'agent-mirage',
    ])
  })

  it('detects cyclic dependencies, missing dependencies, upward/non-canonical layer violations, and ownedTables mismatches', () => {
    const cyclic = [
      stubModule('billing', { requires: ['outpatient'] }),
      stubModule('outpatient', { requires: ['billing'] }),
    ]
    expect(() => validateAndSortModules(cyclic, ['billing', 'outpatient']))
      .toThrow(expect.objectContaining({ code: 'CYCLIC_DEPENDENCY' }))

    const missingDep = [
      stubModule('identity', { tier: 'core' }),
      stubModule('drg-cn', { tier: 'optional', requires: ['billing'] }),
    ]
    expect(() => validateAndSortModules(missingDep, ['identity', 'drg-cn']))
      .toThrow(expect.objectContaining({
        code: 'MISSING_DEPENDENCY',
        moduleId: 'drg-cn',
        missingDependencies: ['billing'],
      }))

    const upward = [
      stubModule('identity', { tier: 'core', layer: 1, requires: ['billing'] }),
      stubModule('billing', { tier: 'domain', layer: 2 }),
    ]
    expect(() => validateAndSortModules(upward, ['identity', 'billing']))
      .toThrow(ModuleGraphError)

    // Non-canonical layer declaration rejected
    const wrongLayer = [
      stubModule('billing', { tier: 'domain', layer: 1 }),
    ]
    expect(() => validateAndSortModules(wrongLayer, ['billing']))
      .toThrow(expect.objectContaining({ code: 'LAYER_VIOLATION', moduleId: 'billing' }))

    // Claiming a table owned by another module rejected
    const wrongTable = [
      stubModule('billing', { tier: 'domain', ownedTables: ['outpatient_case'] }),
    ]
    expect(() => validateAndSortModules(wrongTable, ['billing']))
      .toThrow(expect.objectContaining({ code: 'OWNED_TABLE_MISMATCH', moduleId: 'billing' }))
  })

  it('blocks disabling core modules and modules with direct or transitive dependents, returning ordered dependentChains', () => {
    const definitions = [
      stubModule('identity', { tier: 'core' }),
      stubModule('billing', { tier: 'domain', requires: ['identity'], optionalConsumes: ['drg-cn'] }),
      stubModule('drg-cn', { tier: 'optional', requires: ['billing'] }),
      stubModule('case-simulation', { tier: 'domain', requires: ['drg-cn'] }),
      stubModule('voice', { tier: 'optional', requires: ['identity'], optionalConsumes: ['lakehouse'] }),
      stubModule('lakehouse', { tier: 'optional', requires: ['identity'] }),
    ]
    const enabled: ClinMeshModuleId[] = ['identity', 'billing', 'drg-cn', 'case-simulation', 'voice', 'lakehouse']

    expect(validateToggleOff(definitions, enabled, 'identity')).toEqual({
      canDisable: false,
      targetId: 'identity',
      reason: 'core-module',
      dependentModules: ['billing', 'case-simulation', 'drg-cn', 'lakehouse', 'voice'],
      dependentChains: [
        ['identity', 'billing', 'drg-cn', 'case-simulation'],
        ['identity', 'lakehouse'],
        ['identity', 'voice'],
      ],
    })

    expect(validateToggleOff(definitions, enabled, 'billing')).toEqual({
      canDisable: false,
      targetId: 'billing',
      reason: 'depended-upon',
      dependentModules: ['case-simulation', 'drg-cn'],
      dependentChains: [
        ['billing', 'drg-cn', 'case-simulation'],
      ],
    })

    // Disabling a target referenced ONLY via optionalConsumes (lakehouse <- voice) is allowed!
    expect(validateToggleOff(definitions, enabled, 'lakehouse')).toEqual({
      canDisable: true,
      targetId: 'lakehouse',
      dependentModules: [],
      dependentChains: [],
    })

    expect(validateToggleOff(definitions, enabled, 'voice')).toEqual({
      canDisable: true,
      targetId: 'voice',
      dependentModules: [],
      dependentChains: [],
    })
  })
})

describe('OptionalModuleLoader and ModuleHost lifecycle & Safe-Mode Rollback', () => {
  it('enforces static whitelist, id match, and optional tier in OptionalModuleLoader', async () => {
    const loader = new OptionalModuleLoader()
    loader.register('voice', async () => stubModule('voice', { tier: 'optional' }))
    loader.register('agent-mirage', async () => stubModule('lakehouse', { tier: 'optional' }))
    loader.register('lakehouse', async () => stubModule('lakehouse', { tier: 'domain' }))

    expect(loader.listWhitelisted()).toEqual(['agent-mirage', 'lakehouse', 'voice'])
    const loadedVoice = await loader.load('voice')
    expect(loadedVoice.id).toBe('voice')

    await expect(loader.load('drg-cn')).rejects.toThrow(
      expect.objectContaining({ code: 'MODULE_NOT_WHITELISTED' }),
    )
    await expect(loader.load('agent-mirage')).rejects.toThrow(
      expect.objectContaining({ code: 'MODULE_ID_MISMATCH' }),
    )
    await expect(loader.load('lakehouse')).rejects.toThrow(
      expect.objectContaining({ code: 'MODULE_TIER_INVALID' }),
    )
    expect(() => loader.register('rogue-plugin' as ClinMeshModuleId, async () => stubModule('voice', { tier: 'optional' })))
      .toThrow(ModuleLoaderError)
  })

  it('rejects unknown module IDs and missing domain modules instead of silently degrading to Safe Mode', async () => {
    const modules: ModuleDefinition[] = [
      stubModule('identity', { tier: 'core' }),
    ]

    await expect(ModuleHost.boot({
      modules,
      enabledModules: ['identity', 'bogus-mod' as ClinMeshModuleId],
    })).rejects.toThrow(expect.objectContaining({ code: 'UNKNOWN_MODULE', moduleId: 'bogus-mod' }))

    // Missing domain module `billing` (not in static modules and not in optionalLoader) MUST throw, not roll back!
    await expect(ModuleHost.boot({
      modules,
      enabledModules: ['identity', 'billing'],
    })).rejects.toThrow(expect.objectContaining({ code: 'UNKNOWN_MODULE', moduleId: 'billing' }))
  })

  it('validates providesPorts and consumesPorts against PortRegistry during boot', async () => {
    const billingPort = createPortToken<{ charge(): void }>('billing.port', { owner: 'billing' })

    // Missing providesPorts registration -> fails boot and shuts down BOTH the offending module and previously started modules in reverse order.
    const shutdownEvents: string[] = []
    await expect(ModuleHost.boot({
      modules: [
        stubModule('identity', {
          tier: 'core',
          register() {
            return { shutdown: () => { shutdownEvents.push('shutdown:identity') } }
          },
        }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          providesPorts: [billingPort],
          register() {
            // Deliberately forget to register billingPort while returning a shutdown hook!
            return { shutdown: () => { shutdownEvents.push('shutdown:billing') } }
          },
        }),
      ],
    })).rejects.toThrow(PortRegistryError)
    expect(shutdownEvents).toEqual(['shutdown:billing', 'shutdown:identity'])

    // Missing consumesPorts registration -> fails boot before consumer register() runs.
    const consumerSpy = vi.fn()
    await expect(ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('outpatient', {
          tier: 'domain',
          requires: ['identity'],
          consumesPorts: [billingPort],
          register: consumerSpy,
        }),
      ],
    })).rejects.toThrow(PortRegistryError)
    expect(consumerSpy).not.toHaveBeenCalled()
  })

  it('boots in topological order, wires Hono routes/ports/events/health, lazily loads optional modules, and shuts down in reverse order', async () => {
    const lifecycle: string[] = []
    const dir = makeTempDir('clinmesh-host-boot-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })
    const greetingPort = createPortToken<{ greet(): string }>('identity.greeting', { owner: 'identity' })
    const voiceLoadSpy = vi.fn(async () => stubModule('voice', {
      tier: 'optional',
      requires: ['identity'],
      consumesPorts: [greetingPort],
      register(ctx) {
        lifecycle.push('boot:voice')
        const router = new Hono()
        router.get('/ping', c => c.json({ ok: true, from: ctx.ports.resolve(greetingPort).greet() }))
        ctx.mountRoutes('/api/voice', router)
        ctx.registerHealthCheck('upstream', () => ({ ok: true }))
        return {
          shutdown: () => { lifecycle.push('shutdown:voice') },
        }
      },
    }))
    const unusedLakehouseSpy = vi.fn(async () => stubModule('lakehouse', { tier: 'optional' }))

    const optionalLoader = new OptionalModuleLoader([
      ['voice', voiceLoadSpy],
      ['lakehouse', unusedLakehouseSpy],
    ])

    const modules: ModuleDefinition[] = [
      stubModule('billing', {
        tier: 'domain',
        requires: ['identity'],
        register(ctx) {
          lifecycle.push('boot:billing')
          const router = new Hono()
          router.get('/status', c => c.json({ module: 'billing' }))
          ctx.mountRoutes('/api/billing', router)
          return {
            healthCheck: () => ({ ok: true }),
            shutdown: () => { lifecycle.push('shutdown:billing') },
          }
        },
      }),
      stubModule('identity', {
        tier: 'core',
        requires: [],
        providesPorts: [greetingPort],
        register(ctx) {
          lifecycle.push('boot:identity')
          ctx.ports.register(greetingPort, { greet: () => 'hello-clinmesh' }, { providerModuleId: 'identity' })
          return {
            healthCheck: () => ({ ok: true }),
            shutdown: () => { lifecycle.push('shutdown:identity') },
          }
        },
      }),
    ]

    const host = await ModuleHost.boot({
      modules,
      optionalLoader,
      assemblyStore: store,
      enabledModules: ['identity', 'billing', 'voice'],
      now: () => new Date('2026-12-01T12:00:00.000Z'),
    })

    expect(host.safeMode).toBe(false)
    expect(host.lastBootRollback).toBeUndefined()
    expect(host.bootedModules).toEqual(['identity', 'billing', 'voice'])
    expect(voiceLoadSpy).toHaveBeenCalledTimes(1)
    expect(unusedLakehouseSpy).not.toHaveBeenCalled()

    const voiceResp = await host.app.request('/api/voice/ping')
    expect(voiceResp.status).toBe(200)
    expect(await voiceResp.json()).toEqual({ ok: true, from: 'hello-clinmesh' })

    const billingResp = await host.app.request('/api/billing/status')
    expect(billingResp.status).toBe(200)
    expect(await billingResp.json()).toEqual({ module: 'billing' })

    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.safeMode).toBe(false)
    expect(Object.keys(health.checks).toSorted()).toEqual(['billing', 'identity', 'voice:upstream'])

    const saved = store.read()
    expect(saved?.lastKnownGood).toEqual({
      enabledModules: ['identity', 'billing', 'voice'],
      verifiedAt: '2026-12-01T12:00:00.000Z',
    })

    await host.shutdown()
    await host.shutdown()
    expect(lifecycle).toEqual([
      'boot:identity',
      'boot:billing',
      'boot:voice',
      'shutdown:voice',
      'shutdown:billing',
      'shutdown:identity',
    ])
  })

  it('tears down already-started modules and avoids route leaks when post-register assemblyStore.write throws', async () => {
    const dir = makeTempDir('clinmesh-post-register-fail-')
    const events: string[] = []
    const sharedApp = new Hono()

    const failingStore = new RuntimeAssemblyStore({
      filePath: join(dir, 'runtime-assembly.json'),
      replaceFile: () => {
        throw new Error('Disk full while persisting assembly profile')
      },
    })

    const modules: ModuleDefinition[] = [
      stubModule('identity', {
        tier: 'core',
        register(ctx) {
          events.push('register:identity')
          const router = new Hono()
          router.get('/me', c => c.json({ ok: true }))
          ctx.mountRoutes('/api/identity', router)
          return { shutdown: () => { events.push('shutdown:identity') } }
        },
      }),
      stubModule('billing', {
        tier: 'domain',
        requires: ['identity'],
        register(ctx) {
          events.push('register:billing')
          const router = new Hono()
          router.get('/ping', c => c.json({ ok: true }))
          ctx.mountRoutes('/api/billing', router)
          return { shutdown: () => { events.push('shutdown:billing') } }
        },
      }),
    ]

    await expect(ModuleHost.boot({
      modules,
      assemblyStore: failingStore,
      app: sharedApp,
    })).rejects.toThrow('Disk full while persisting assembly profile')

    expect(events).toEqual([
      'register:identity',
      'register:billing',
      'shutdown:billing',
      'shutdown:identity',
    ])
    // Routes were not mounted onto caller-supplied app because store write failed first.
    expect((await sharedApp.request('/api/identity/me')).status).toBe(404)
    expect((await sharedApp.request('/api/billing/ping')).status).toBe(404)
  })

  it('rolls back to lastKnownGood in degraded Safe Mode when a newly enabled optional module throws during register', async () => {
    const dir = makeTempDir('clinmesh-rollback-register-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })
    const events: string[] = []

    const modules: ModuleDefinition[] = [
      stubModule('identity', {
        tier: 'core',
        register(ctx) {
          events.push('register:identity')
          const router = new Hono()
          router.get('/me', c => c.json({ ok: true }))
          ctx.mountRoutes('/api/identity', router)
          return { shutdown: () => { events.push('shutdown:identity') } }
        },
      }),
      stubModule('billing', {
        tier: 'domain',
        requires: ['identity'],
        register(ctx) {
          events.push('register:billing')
          const router = new Hono()
          router.get('/ping', c => c.json({ billing: true }))
          ctx.mountRoutes('/api/billing', router)
          return { shutdown: () => { events.push('shutdown:billing') } }
        },
      }),
    ]

    const optionalLoader = new OptionalModuleLoader([
      ['agent-mirage', async () => stubModule('agent-mirage', {
        tier: 'optional',
        requires: ['identity'],
        register(ctx) {
          events.push('register:agent-mirage')
          const leakedRouter = new Hono()
          leakedRouter.get('/leak', c => c.json({ leaked: true }))
          ctx.mountRoutes('/api/mirage', leakedRouter)
          throw new Error('Mirage VFS backend failed to mount')
        },
      })],
    ])

    const healthyHost = await ModuleHost.boot({
      modules,
      optionalLoader,
      assemblyStore: store,
      enabledModules: ['identity', 'billing'],
      now: () => new Date('2026-12-01T13:00:00.000Z'),
    })
    expect(healthyHost.safeMode).toBe(false)
    await healthyHost.shutdown()
    events.length = 0

    store.update(current => ({
      ...current,
      enabledModules: ['identity', 'billing', 'agent-mirage'],
      updatedAt: '2026-12-01T13:05:00.000Z',
    }))

    const safeHost = await ModuleHost.boot({
      modules,
      optionalLoader,
      assemblyStore: store,
      now: () => new Date('2026-12-01T13:06:00.000Z'),
    })

    expect(safeHost.safeMode).toBe(true)
    expect(safeHost.bootedModules).toEqual(['identity', 'billing'])
    expect(safeHost.lastBootRollback).toEqual({
      failedModuleId: 'agent-mirage',
      reason: 'Mirage VFS backend failed to mount',
      rolledBackAt: '2026-12-01T13:06:00.000Z',
      attemptedModules: ['identity', 'billing', 'agent-mirage'],
    })

    expect(events).toEqual([
      'register:identity',
      'register:billing',
      'register:agent-mirage',
      'shutdown:billing',
      'shutdown:identity',
      'register:identity',
      'register:billing',
    ])

    expect((await safeHost.app.request('/api/mirage/leak')).status).toBe(404)
    expect((await safeHost.app.request('/api/billing/ping')).status).toBe(200)

    const persisted = store.read()
    expect(persisted?.enabledModules).toEqual(['identity', 'billing'])
    expect(persisted?.lastKnownGood).toEqual({
      enabledModules: ['identity', 'billing'],
      verifiedAt: '2026-12-01T13:00:00.000Z',
    })
    expect(persisted?.lastBootRollback).toEqual(safeHost.lastBootRollback)

    const health = await safeHost.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.safeMode).toBe(true)
    expect(health.lastBootRollback?.failedModuleId).toBe('agent-mirage')

    await safeHost.shutdown()
  })

  it('prunes chained optional dependents cleanly when a lastKnownGood optional module fails during boot', async () => {
    const dir = makeTempDir('clinmesh-chained-rollback-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })

    // lastKnownGood contains identity (core), lakehouse (optional), and agent-mirage (optional, depends on lakehouse).
    store.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'lakehouse', 'agent-mirage'],
      lastKnownGood: {
        enabledModules: ['identity', 'lakehouse', 'agent-mirage'],
        verifiedAt: '2026-12-01T13:30:00.000Z',
      },
      now: () => new Date('2026-12-01T13:30:00.000Z'),
    }))

    const modules: ModuleDefinition[] = [
      stubModule('identity', { tier: 'core' }),
    ]

    // Sub-case A: lakehouse fails during load() -> agent-mirage (depends on lakehouse) MUST be pruned without crashing!
    const loaderFailOnLoad = new OptionalModuleLoader([
      ['lakehouse', async () => {
        throw new Error('DuckDB native binding unavailable')
      }],
      ['agent-mirage', async () => stubModule('agent-mirage', {
        tier: 'optional',
        requires: ['lakehouse'],
      })],
    ])

    const safeHostAfterLoadFail = await ModuleHost.boot({
      modules,
      optionalLoader: loaderFailOnLoad,
      assemblyStore: store,
      now: () => new Date('2026-12-01T13:35:00.000Z'),
    })

    expect(safeHostAfterLoadFail.safeMode).toBe(true)
    expect(safeHostAfterLoadFail.bootedModules).toEqual(['identity'])
    expect(safeHostAfterLoadFail.lastBootRollback).toEqual({
      failedModuleId: 'lakehouse',
      reason: 'DuckDB native binding unavailable',
      rolledBackAt: '2026-12-01T13:35:00.000Z',
      attemptedModules: ['identity', 'lakehouse', 'agent-mirage'],
    })
    await safeHostAfterLoadFail.shutdown()

    // Sub-case B: lakehouse fails during register() -> agent-mirage pruned cleanly while unrelated domain module stays up!
    const storeB = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly-b.json') })
    storeB.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'lakehouse', 'agent-mirage'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing', 'lakehouse', 'agent-mirage'],
        verifiedAt: '2026-12-01T13:30:00.000Z',
      },
      now: () => new Date('2026-12-01T13:30:00.000Z'),
    }))

    const loaderFailOnRegister = new OptionalModuleLoader([
      ['lakehouse', async () => stubModule('lakehouse', {
        tier: 'optional',
        requires: ['identity'],
        register() {
          throw new Error('Lakehouse parquet directory unreadable')
        },
      })],
      ['agent-mirage', async () => stubModule('agent-mirage', {
        tier: 'optional',
        requires: ['lakehouse'],
      })],
    ])

    const safeHostAfterRegisterFail = await ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      optionalLoader: loaderFailOnRegister,
      assemblyStore: storeB,
      now: () => new Date('2026-12-01T13:36:00.000Z'),
    })

    expect(safeHostAfterRegisterFail.safeMode).toBe(true)
    expect(safeHostAfterRegisterFail.bootedModules).toEqual(['identity', 'billing'])
    expect(safeHostAfterRegisterFail.lastBootRollback?.failedModuleId).toBe('lakehouse')
    await safeHostAfterRegisterFail.shutdown()
  })

  it('rolls back on optional loader import failure while preserving mandatory core and domain modules when no lastKnownGood exists', async () => {
    const dir = makeTempDir('clinmesh-rollback-load-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })

    store.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'lakehouse'],
      now: () => new Date('2026-12-01T14:00:00.000Z'),
    }))

    const modules: ModuleDefinition[] = [
      stubModule('identity', { tier: 'core' }),
      stubModule('billing', { tier: 'domain', requires: ['identity'] }),
    ]
    const optionalLoader = new OptionalModuleLoader([
      ['lakehouse', async () => {
        throw new Error('Cannot find package duckdb')
      }],
    ])

    const host = await ModuleHost.boot({
      modules,
      optionalLoader,
      assemblyStore: store,
      now: () => new Date('2026-12-01T14:01:00.000Z'),
    })

    expect(host.safeMode).toBe(true)
    expect(host.bootedModules).toEqual(['identity', 'billing'])
    expect(host.lastBootRollback).toEqual({
      failedModuleId: 'lakehouse',
      reason: 'Cannot find package duckdb',
      rolledBackAt: '2026-12-01T14:01:00.000Z',
      attemptedModules: ['identity', 'billing', 'lakehouse'],
    })
    expect(store.read()?.enabledModules).toEqual(['identity', 'billing'])
    expect(store.read()?.lastBootRollback?.failedModuleId).toBe('lakehouse')
    await host.shutdown()
  })

  it('refuses boot fail-closed when a domain module fails during link/start on primary boot or during safe-mode rollback (never degrades to core-only)', async () => {
    const dir = makeTempDir('clinmesh-domain-fail-closed-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })
    const initialProfile = createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'lakehouse'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing'],
        verifiedAt: '2026-12-08T00:00:00.000Z',
      },
      now: () => new Date('2026-12-08T00:01:00.000Z'),
    })
    store.write(initialProfile)

    // (a1) Domain module failing during primary link refuses boot fail-closed even when assemblyStore & lastKnownGood exist.
    await expect(ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          link() {
            throw new Error('Primary domain link failed')
          },
        }),
      ],
      enabledModules: ['identity', 'billing'],
    })).rejects.toThrow('Primary domain link failed')

    // (a2) Domain module failing during primary start refuses boot fail-closed.
    await expect(ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          start() {
            throw new Error('Primary domain start failed')
          },
        }),
      ],
      enabledModules: ['identity', 'billing'],
    })).rejects.toThrow('Primary domain start failed')

    // (b) Optional module fails on primary boot (entering safe-mode rollback), and domain module fails during rollback link ->
    //     MUST refuse boot fail-closed and NEVER degrade to core-only ['identity']!
    let billingLinkAttempts = 0
    const beforeRollbackDisk = readFileSync(join(dir, 'runtime-assembly.json'), 'utf8')
    await expect(ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          link() {
            billingLinkAttempts += 1
            if (billingLinkAttempts >= 2) {
              throw new Error('Rollback domain link failed')
            }
          },
        }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['lakehouse', async () => stubModule('lakehouse', {
          tier: 'optional',
          requires: ['identity'],
          start() {
            throw new Error('Optional lakehouse start failed')
          },
        })],
      ]),
    })).rejects.toThrow('Rollback domain link failed')

    expect(billingLinkAttempts).toBe(2)
    expect(readFileSync(join(dir, 'runtime-assembly.json'), 'utf8')).toBe(beforeRollbackDisk)
  })

  it('re-throws when a core module fails during register instead of silently degrading', async () => {
    const modules: ModuleDefinition[] = [
      stubModule('identity', {
        tier: 'core',
        register() {
          throw new Error('Core identity store failed')
        },
      }),
    ]

    await expect(ModuleHost.boot({ modules })).rejects.toThrow('Core identity store failed')
  })
})

describe('CLINMESH_MODULE_CATALOG single source of truth', () => {
  it('declares all 24 L1-L4 modules with canonical layers, tiers, worlds, experimental flag, and disabled route prefixes', () => {
    expect(CLINMESH_MODULE_CATALOG).toHaveLength(24)
    expect(CLINMESH_MODULE_CATALOG.map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'pharmacy',
      'billing',
      'drg-cn',
      'remote-distribution',
      'previsit',
      'outpatient',
      'inpatient',
      'clinical-proposal',
      'longitudinal-care',
      'case-simulation',
      'agent-runtime',
      'voice',
      'fhir-interop',
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'agent-mirage',
      'medical-spatial',
    ])

    const byId = new Map(CLINMESH_MODULE_CATALOG.map(entry => [entry.id, entry]))

    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 1).map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 2).map(entry => entry.id)).toEqual([
      'clinical-evidence',
      'cds',
      'diagnostics',
      'pharmacy',
      'billing',
      'drg-cn',
      'remote-distribution',
      'previsit',
      'outpatient',
      'inpatient',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 3).map(entry => entry.id)).toEqual([
      'clinical-proposal',
      'longitudinal-care',
      'case-simulation',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 4).map(entry => entry.id)).toEqual([
      'agent-runtime',
      'voice',
      'fhir-interop',
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'agent-mirage',
      'medical-spatial',
    ])

    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.tier === 'core').map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.tier === 'optional').map(entry => entry.id)).toEqual([
      'drg-cn',
      'remote-distribution',
      'voice',
      'fhir-interop',
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'agent-mirage',
      'medical-spatial',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.experimental === true).map(entry => entry.id)).toEqual([
      'agent-mirage',
    ])

    // Only case-simulation and agent-mirage are sandbox-only; the remaining 19 support sandbox + live.
    expect(
      CLINMESH_MODULE_CATALOG
        .filter(entry => !entry.worlds.includes('live'))
        .map(entry => entry.id),
    ).toEqual(['case-simulation', 'agent-mirage'])
    for (const entry of CLINMESH_MODULE_CATALOG) {
      expect(entry.worlds).toContain('sandbox')
    }

    const nonOptionalModules = CLINMESH_MODULE_CATALOG.filter(entry => entry.tier !== 'optional')
    expect(nonOptionalModules).toHaveLength(15)
    for (const entry of nonOptionalModules) {
      expect(entry.disabledRoutePrefixes, entry.id).toEqual([])
    }

    expect(byId.get('drg-cn')?.disabledRoutePrefixes).toEqual([
      '/api/his/v1/inpatient/admissions/:admissionId/drg/*',
    ])
    expect(byId.get('remote-distribution')?.disabledRoutePrefixes).toEqual(['/api/data/v1/remotes'])
    expect(byId.get('voice')?.disabledRoutePrefixes).toEqual(['/api/voice/*', '/api/his/v1/voice/*'])
    expect(byId.get('fhir-interop')?.disabledRoutePrefixes).toEqual(['/fhir/R5/*'])
    expect(byId.get('collaboration-canvas')?.disabledRoutePrefixes).toEqual(['/api/open-artifact'])
    expect(byId.get('imaging-viewer')?.disabledRoutePrefixes).toEqual([])
    expect(byId.get('lakehouse')?.disabledRoutePrefixes).toEqual(['/api/data/v1/lakehouse/*'])
    expect(byId.get('agent-mirage')?.disabledRoutePrefixes).toEqual(['/api/agent/mirage/*'])
    expect(byId.get('medical-spatial')?.disabledRoutePrefixes).toEqual(['/api/medical-spatial/*'])

    // Consumers derive directly from CLINMESH_MODULE_CATALOG
    expect([...CLINMESH_MODULE_IDS]).toEqual(CLINMESH_MODULE_CATALOG.map(entry => entry.id))
    expect(CANONICAL_MODULE_CATALOG.map(entry => ({
      id: entry.id,
      layer: entry.layer,
      tier: entry.tier,
      worlds: entry.worlds,
      disabledRoutePrefixes: entry.disabledRoutePrefixes,
      experimental: entry.experimental,
    }))).toEqual(CLINMESH_MODULE_CATALOG.map(entry => ({
      id: entry.id,
      layer: entry.layer,
      tier: entry.tier,
      worlds: entry.worlds,
      disabledRoutePrefixes: entry.disabledRoutePrefixes,
      experimental: entry.experimental,
    })))

    // Drift guard: data-governance CANONICAL_MODULE_CATALOG `dependsOn` MUST stay 1:1 with real modules/*/module.ts `requires`
    const realModuleDefinitions: readonly ModuleDefinition[] = [
      identityModule,
      hospitalCatalogModule,
      dataGovernanceModule,
      clinicalEvidenceModule,
      cdsModule,
      diagnosticsModule,
      pharmacyModule,
      billingModule,
      drgCnModule,
      remoteDistributionModule,
      previsitModule,
      outpatientModule,
      inpatientModule,
      clinicalProposalModule,
      longitudinalCareModule,
      caseSimulationModule,
      agentRuntimeModule,
      voiceModule,
      fhirInteropModule,
      collaborationCanvasModule,
      imagingViewerModule,
      lakehouseModule,
      agentMirageModule,
      medicalSpatialModule,
    ]
    const realById = new Map<ClinMeshModuleId, ModuleDefinition>(
      realModuleDefinitions.map(mod => [mod.id, mod]),
    )
    expect(realById.size).toBe(CLINMESH_MODULE_CATALOG.length)
    for (const entry of CANONICAL_MODULE_CATALOG) {
      const realMod = realById.get(entry.id)
      expect(realMod, `Missing real ModuleDefinition for ${entry.id}`).toBeDefined()
      expect(entry.dependsOn, `${entry.id} dependsOn drifted from module.ts requires`).toEqual(realMod!.requires)
      expect(entry.layer, `${entry.id} layer`).toBe(realMod!.layer)
      expect(entry.tier, `${entry.id} tier`).toBe(realMod!.tier)
      expect(entry.worlds, `${entry.id} worlds`).toEqual(realMod!.worlds)
    }

    expect(assemblyProfileUpdateRequestSchema.safeParse({
      enabledModules: CLINMESH_MODULE_CATALOG.map(entry => entry.id),
    }).success).toBe(true)
    expect(assemblyProfileUpdateRequestSchema.safeParse({
      enabledModules: ['nonexistent-module'],
    }).success).toBe(false)
  })

  it('mounts all 8 disabled optional module 503 guards directly in ModuleHost (and app.ts delegates without iterating catalog)', async () => {
    const appSource = readFileSync(
      resolve(fileURLToPath(new URL('../src/app.ts', import.meta.url))),
      'utf8',
    )
    expect(appSource).not.toContain('CLINMESH_MODULE_CATALOG')
    expect(appSource).not.toContain('disabledRoutePrefixes')
    expect(appSource).not.toContain('MODULE_DISABLED')

    const hostWithoutOptional = await ModuleHost.boot({
      modules: [stubModule('identity', { tier: 'core' })],
    })
    try {
      expect([...new Set(hostWithoutOptional.disabledRouteGuards.map(guard => guard.moduleId))]).toEqual([
        'diagnostics',
        'drg-cn',
        'remote-distribution',
        'case-simulation',
        'agent-runtime',
        'voice',
        'fhir-interop',
        'collaboration-canvas',
        'lakehouse',
        'agent-mirage',
        'medical-spatial',
      ])

      const disabledSamples: ReadonlyArray<readonly [ClinMeshModuleId, string]> = [
        ['drg-cn', '/api/his/v1/inpatient/admissions/adm-1/drg/review'],
        ['remote-distribution', '/api/data/v1/remotes'],
        ['remote-distribution', '/api/data/v1/remotes/local-dev/packs'],
        ['voice', '/api/voice/config'],
        ['fhir-interop', '/fhir/R5/metadata'],
        ['collaboration-canvas', '/api/open-artifact/status'],
        ['lakehouse', '/api/data/v1/lakehouse/status'],
        ['agent-mirage', '/api/agent/mirage/v1/status'],
        ['medical-spatial', '/api/medical-spatial/v1/status'],
      ]

      // Direct ModuleHost.app returns 503 MODULE_DISABLED even without createApp()
      for (const [moduleId, path] of disabledSamples) {
        const directResponse = await hostWithoutOptional.app.request(path)
        expect(directResponse.status, `direct ${moduleId} ${path}`).toBe(503)
        expect(await directResponse.json()).toMatchObject({
          error: {
            code: 'MODULE_DISABLED',
            message: expect.stringContaining(`"${moduleId}"`),
          },
        })
      }

      // createApp({ moduleHost }) preserves exact 503 response & correlationId consistency
      const app = createApp({ moduleHost: hostWithoutOptional })
      for (const [moduleId, path] of disabledSamples) {
        const response = await app.request(path)
        expect(response.status, `${moduleId} ${path}`).toBe(503)
        const headerCorrelationId = response.headers.get('X-Correlation-Id')
        expect(headerCorrelationId).toBeTruthy()
        expect(await response.json()).toMatchObject({
          error: {
            code: 'MODULE_DISABLED',
            correlationId: headerCorrelationId,
            message: expect.stringContaining(`"${moduleId}"`),
          },
        })
      }
    } finally {
      await hostWithoutOptional.shutdown()
    }

    const hostWithVoice = await ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('voice', {
          tier: 'optional',
          requires: ['identity'],
          register(context) {
            const router = new Hono()
            router.get('/api/voice/config', c => c.json({ ok: true }))
            context.mountRoutes('/', router)
          },
        }),
      ],
    })
    try {
      expect(hostWithVoice.disabledRouteGuards.map(guard => guard.moduleId)).not.toContain('voice')
      const app = createApp({ moduleHost: hostWithVoice })
      const voiceResponse = await app.request('/api/voice/config')
      expect(voiceResponse.status).toBe(200)
      expect(await voiceResponse.json()).toEqual({ ok: true })

      const mirageResponse = await app.request('/api/agent/mirage/v1/status')
      expect(mirageResponse.status).toBe(503)
    } finally {
      await hostWithVoice.shutdown()
    }
  })
})

describe('W1-3a: ModuleHost requires/optionalConsumes, lazy port proxy, three-phase lifecycle, and world validation', () => {
  it('only uses requires for topological sorting and allows mutual optionalConsumes without reporting a cycle', () => {
    const definitions: ModuleDefinition[] = [
      stubModule('identity', { tier: 'core', requires: [] }),
      stubModule('billing', { tier: 'domain', requires: ['identity'], optionalConsumes: ['drg-cn', 'outpatient'] }),
      stubModule('drg-cn', { tier: 'optional', requires: ['billing'], optionalConsumes: ['billing', 'outpatient'] }),
      stubModule('outpatient', { tier: 'domain', requires: ['identity'], optionalConsumes: ['billing', 'drg-cn', 'voice'] }),
    ]

    // Mutual optionalConsumes (billing <-> drg-cn <-> outpatient) AND disabled optional target ('voice') MUST NOT fail or report a cycle!
    const sorted = validateAndSortModules(definitions, ['outpatient', 'drg-cn', 'billing', 'identity'])
    expect(sorted.map(mod => mod.id)).toEqual(['identity', 'billing', 'drg-cn', 'outpatient'])

    // Hard requires cycle still fails deterministically.
    const hardCycle: ModuleDefinition[] = [
      stubModule('billing', { tier: 'domain', requires: ['outpatient'] }),
      stubModule('outpatient', { tier: 'domain', requires: ['billing'] }),
    ]
    expect(() => validateAndSortModules(hardCycle, ['billing', 'outpatient']))
      .toThrow(expect.objectContaining({ code: 'CYCLIC_DEPENDENCY' }))
  })

  it('creates typed lazy optional port proxies that throw MODULE_DISABLED when disabled and forward transparently (with this binding and no Promise then-trap) when enabled', async () => {
    interface DrgCapabilityPort {
      readonly version: string
      readonly nested: { readonly compute: (factor: number) => number }
      score(base: number): number
      asyncScore(base: number): Promise<number>
    }

    const drgToken = createPortToken<DrgCapabilityPort>('drg-cn.capability', { owner: 'drg-cn' })
    const registry = new PortRegistry()
    const proxy = createLazyOptionalPortProxy(registry, drgToken)

    // 1. Promise resolution must NOT trap `then` / `catch` / `finally` when disabled.
    const resolvedDisabled = await Promise.resolve(proxy)
    expect(resolvedDisabled).toBe(proxy)

    // 2. Direct, destructured, .call/.apply/.bind, and nested method calls deterministically throw MODULE_DISABLED (503).
    expect(() => proxy.score(10)).toThrow(ModuleDisabledError)
    expect(() => proxy.score(10)).toThrow(expect.objectContaining({
      code: 'MODULE_DISABLED',
      status: 503,
      portId: 'drg-cn.capability',
      moduleId: 'drg-cn',
    }))
    const detachedScore = proxy.score
    expect(() => detachedScore(10)).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))
    expect(() => proxy.score.call(null, 10)).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))
    expect(() => proxy.nested.compute(3)).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))

    // 3. Register a class instance using private `#fields` -> proxy transparently forwards property reads & bound `this` methods.
    class LiveDrgImpl implements DrgCapabilityPort {
      readonly #multiplier: number
      readonly version = 'CHS-DRG-3.0'
      readonly nested: { readonly compute: (factor: number) => number }

      constructor(multiplier: number) {
        this.#multiplier = multiplier
        this.nested = {
          compute: factor => factor * this.#multiplier,
        }
      }

      score(base: number): number {
        return base * this.#multiplier
      }

      async asyncScore(base: number): Promise<number> {
        return base * this.#multiplier + 1
      }
    }

    registry.register(drgToken, new LiveDrgImpl(5), { providerModuleId: 'drg-cn' })

    expect(proxy.version).toBe('CHS-DRG-3.0')
    expect(proxy.score(7)).toBe(35)
    const boundScore = proxy.score
    expect(boundScore(4)).toBe(20)
    expect(proxy.nested.compute(6)).toBe(30)
    expect(await proxy.asyncScore(4)).toBe(21)

    // 4. Unregistering reverts the same proxy deterministically back to MODULE_DISABLED.
    registry.unregister(drgToken)
    expect(() => proxy.score(1)).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))
  })

  it('executes register -> link -> start in strict phase order, exposes read-only kernel services, wires mutual optional ports in link, and keeps background tasks out of link', async () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    try {
      applyMigrations(db)
      const uow = new SqliteUnitOfWork({ database: db })
      uow.workspaces.install({
        workspaceId: 'ws-w1-3a',
        epoch: 'epoch-1',
        scenarioId: 'scenario-1',
        scenarioRunId: 'run-1',
        workspaceName: 'W1-3a Test Workspace',
      })

      const billingPort = createPortToken<{ readonly label: string; quote(n: number): number }>('billing.quote', { owner: 'billing' })
      const drgPort = createPortToken<{ estimate(n: number): number }>('drg-cn.estimate', { owner: 'drg-cn' })
      const billingHook = createInTransactionHookToken<{ amount: number }>('billing.charged', { publisherModuleId: 'billing' })

      const events: string[] = []
      const hookObserved: number[] = []
      let backgroundTasksStarted = 0
      let billingDrgProxy!: { estimate(n: number): number }
      let drgBillingProxy!: { readonly label: string; quote(n: number): number }

      const host = await ModuleHost.boot({
        unitOfWork: uow,
        modules: [
          stubModule('identity', {
            tier: 'core',
            register(ctx) {
              events.push('register:identity')
              // Read-only kernel service set exposed in register context
              expect(ctx.worldMode).toBe('sandbox')
              expect(ctx.businessClock).toBe(uow.businessClock)
              expect(ctx.inTransactionHooks).toBe(uow.inTransactionHooks)
              expect(ctx.commands).toBe(uow.commands)
              expect(ctx.unitOfWork).toBe(uow)
              expect(ctx.fhir).toBe(uow.fhir)
              expect(ctx.outbox).toBe(ctx.kernel.outbox)
              expect(Object.isFrozen(ctx.kernel)).toBe(true)
              expect(Object.isFrozen(ctx)).toBe(true)
              return {
                link() {
                  events.push('link:identity')
                  expect(backgroundTasksStarted).toBe(0)
                },
                start() {
                  events.push('start:identity')
                  backgroundTasksStarted += 1
                },
                stop() {
                  events.push('stop:identity')
                },
                close() {
                  events.push('close:identity')
                },
              }
            },
          }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            optionalConsumes: ['drg-cn'],
            providesPorts: [billingPort],
            publishesHooks: [billingHook],
            register(ctx) {
              events.push('register:billing')
              ctx.ports.register(billingPort, { label: 'std', quote: n => n * 2 }, { providerModuleId: 'billing' })
              return {
                link(linkCtx) {
                  events.push('link:billing')
                  expect(backgroundTasksStarted).toBe(0)
                  expect(linkCtx.isModuleEnabled('drg-cn')).toBe(true)
                  billingDrgProxy = linkCtx.optionalPort(drgPort)
                },
                start() {
                  events.push('start:billing')
                  backgroundTasksStarted += 1
                },
                stop() {
                  events.push('stop:billing')
                },
                close() {
                  events.push('close:billing')
                },
              }
            },
          }),
          stubModule('drg-cn', {
            tier: 'optional',
            requires: ['billing'],
            optionalConsumes: ['billing'],
            providesPorts: [drgPort],
            subscribesHooks: [billingHook],
            register(ctx) {
              events.push('register:drg-cn')
              ctx.ports.register(drgPort, { estimate: n => n * 10 }, { providerModuleId: 'drg-cn' })
              return {
                link(linkCtx) {
                  events.push('link:drg-cn')
                  expect(backgroundTasksStarted).toBe(0)
                  drgBillingProxy = linkCtx.optionalPort(billingPort)
                  linkCtx.inTransactionHooks!.register(billingHook, {
                    subscriberModuleId: 'drg-cn',
                    handler: payload => { hookObserved.push(payload.amount) },
                  })
                  linkCtx.outbox.register({
                    kind: 'drg.recalc',
                    ownerModuleId: 'drg-cn',
                    schema: z.object({ id: z.string() }),
                    handler: async () => ({ status: 'completed' }),
                  })
                },
                start() {
                  events.push('start:drg-cn')
                  backgroundTasksStarted += 1
                },
                stop() {
                  events.push('stop:drg-cn')
                },
                close() {
                  events.push('close:drg-cn')
                },
              }
            },
          }),
        ],
        enabledModules: ['identity', 'billing', 'drg-cn'],
      })

      // Strict 3-phase ordering: ALL register -> ALL link -> ALL start
      expect(events).toEqual([
        'register:identity',
        'register:billing',
        'register:drg-cn',
        'link:identity',
        'link:billing',
        'link:drg-cn',
        'start:identity',
        'start:billing',
        'start:drg-cn',
      ])
      expect(backgroundTasksStarted).toBe(3)
      expect(billingDrgProxy.estimate(4)).toBe(40)
      expect(drgBillingProxy.quote(3)).toBe(6)
      expect(host.outbox.listKinds()).toEqual(['drg.recalc'])

      // In-transaction hook wired during `link` executes synchronously inside command transaction
      uow.commands.execute(
        {
          context: {
            workspaceId: 'ws-w1-3a',
            epoch: 'epoch-1',
            actorId: 'actor-1',
            roleCode: 'billing-clerk',
            scenarioRunId: 'run-1',
          },
          dataSchema: z.object({ ok: z.boolean() }),
          expectedVersions: {},
          idempotencyKey: 'idem-w1-3a-hook',
          input: {},
          operation: 'test.billing-hook',
        },
        (tx) => {
          tx.publishHook(billingHook, { amount: 250 })
          return { data: { ok: true }, effects: [] }
        },
      )
      expect(hookObserved).toEqual([250])

      // Shutdown stops started modules in reverse order, then closes registered modules in reverse order, and is idempotent!
      events.length = 0
      await host.shutdown()
      await host.shutdown()
      expect(events).toEqual([
        'stop:drg-cn',
        'stop:billing',
        'stop:identity',
        'close:drg-cn',
        'close:billing',
        'close:identity',
      ])

      // After shutdown, lazy optional proxy deterministically throws MODULE_DISABLED.
      expect(() => billingDrgProxy.estimate(4)).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))
    } finally {
      db.close()
    }
  })

  it('cleans up in reverse order (stop started -> close registered, idempotent) and refuses boot when core/domain fails in link or start', async () => {
    // Sub-case A: domain fails in `link` -> ZERO `start` hooks run, ALL registered modules close in reverse order.
    const linkFailEvents: string[] = []
    let linkFailBackgroundTasks = 0
    await expect(ModuleHost.boot({
      modules: [
        stubModule('identity', {
          tier: 'core',
          register() {
            linkFailEvents.push('register:identity')
            return {
              link() { linkFailEvents.push('link:identity') },
              start() { linkFailBackgroundTasks += 1; linkFailEvents.push('start:identity') },
              stop() { linkFailEvents.push('stop:identity') },
              close() { linkFailEvents.push('close:identity') },
            }
          },
        }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          register() {
            linkFailEvents.push('register:billing')
            return {
              link() {
                linkFailEvents.push('link:billing:throw')
                throw new Error('Billing link wiring failed')
              },
              start() { linkFailBackgroundTasks += 1; linkFailEvents.push('start:billing') },
              stop() { linkFailEvents.push('stop:billing') },
              close() { linkFailEvents.push('close:billing') },
            }
          },
        }),
        stubModule('outpatient', {
          tier: 'domain',
          requires: ['billing'],
          register() {
            linkFailEvents.push('register:outpatient')
            return {
              link() { linkFailEvents.push('link:outpatient') },
              start() { linkFailBackgroundTasks += 1; linkFailEvents.push('start:outpatient') },
              stop() { linkFailEvents.push('stop:outpatient') },
              close() { linkFailEvents.push('close:outpatient') },
            }
          },
        }),
      ],
    })).rejects.toThrow('Billing link wiring failed')

    expect(linkFailBackgroundTasks).toBe(0)
    expect(linkFailEvents).toEqual([
      'register:identity',
      'register:billing',
      'register:outpatient',
      'link:identity',
      'link:billing:throw',
      'close:outpatient',
      'close:billing',
      'close:identity',
    ])

    // Sub-case B: domain fails in `start` -> already-started modules stop in reverse order FIRST, then ALL registered close in reverse order.
    const startFailEvents: string[] = []
    await expect(ModuleHost.boot({
      modules: [
        stubModule('identity', {
          tier: 'core',
          register() {
            startFailEvents.push('register:identity')
            return {
              start() { startFailEvents.push('start:identity') },
              stop() { startFailEvents.push('stop:identity') },
              close() { startFailEvents.push('close:identity') },
            }
          },
        }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          register() {
            startFailEvents.push('register:billing')
            return {
              start() { startFailEvents.push('start:billing') },
              stop() { startFailEvents.push('stop:billing') },
              close() { startFailEvents.push('close:billing') },
            }
          },
        }),
        stubModule('outpatient', {
          tier: 'domain',
          requires: ['billing'],
          register() {
            startFailEvents.push('register:outpatient')
            return {
              start() {
                startFailEvents.push('start:outpatient:throw')
                throw new Error('Outpatient background scanner failed to start')
              },
              stop() { startFailEvents.push('stop:outpatient') },
              close() { startFailEvents.push('close:outpatient') },
            }
          },
        }),
      ],
    })).rejects.toThrow('Outpatient background scanner failed to start')

    expect(startFailEvents).toEqual([
      'register:identity',
      'register:billing',
      'register:outpatient',
      'start:identity',
      'start:billing',
      'start:outpatient:throw',
      'stop:outpatient',
      'stop:billing',
      'stop:identity',
      'close:outpatient',
      'close:billing',
      'close:identity',
    ])
  })

  it('rolls back to lastKnownGood in Safe Mode when an optional module fails during link or start, cleaning up partial phases first', async () => {
    const dir = makeTempDir('clinmesh-rollback-phases-')
    const drgToken = createPortToken<{ ping(): string }>('drg-cn.ping', { owner: 'drg-cn' })

    // Sub-case A: optional module fails in `link`
    const storeLink = new RuntimeAssemblyStore({ filePath: join(dir, 'link-rollback.json') })
    const linkEvents: string[] = []
    let billingDrgProxy!: { ping(): string }

    const baseModules = (log: string[]): ModuleDefinition[] => [
      stubModule('identity', {
        tier: 'core',
        register() {
          log.push('register:identity')
          return {
            link() { log.push('link:identity') },
            start() { log.push('start:identity') },
            stop() { log.push('stop:identity') },
            close() { log.push('close:identity') },
          }
        },
      }),
      stubModule('billing', {
        tier: 'domain',
        requires: ['identity'],
        optionalConsumes: ['drg-cn'],
        register() {
          log.push('register:billing')
          return {
            link(ctx) {
              log.push('link:billing')
              billingDrgProxy = ctx.optionalPort(drgToken)
            },
            start() { log.push('start:billing') },
            stop() { log.push('stop:billing') },
            close() { log.push('close:billing') },
          }
        },
      }),
    ]

    storeLink.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'drg-cn'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing'],
        verifiedAt: '2026-12-08T00:00:00.000Z',
      },
      now: () => new Date('2026-12-08T00:01:00.000Z'),
    }))

    const loaderFailInLink = new OptionalModuleLoader([
      ['drg-cn', async () => stubModule('drg-cn', {
        tier: 'optional',
        requires: ['billing'],
        register() {
          linkEvents.push('register:drg-cn')
          return {
            link() {
              linkEvents.push('link:drg-cn:throw')
              throw new Error('DRG link hook failed')
            },
            start() { linkEvents.push('start:drg-cn') },
            stop() { linkEvents.push('stop:drg-cn') },
            close() { linkEvents.push('close:drg-cn') },
          }
        },
      })],
    ])

    const safeLinkHost = await ModuleHost.boot({
      modules: baseModules(linkEvents),
      optionalLoader: loaderFailInLink,
      assemblyStore: storeLink,
      now: () => new Date('2026-12-08T00:02:00.000Z'),
    })

    expect(safeLinkHost.safeMode).toBe(true)
    expect(safeLinkHost.bootedModules).toEqual(['identity', 'billing'])
    expect(safeLinkHost.lastBootRollback?.failedModuleId).toBe('drg-cn')
    expect(safeLinkHost.lastBootRollback?.reason).toBe('DRG link hook failed')
    expect(linkEvents).toEqual([
      'register:identity',
      'register:billing',
      'register:drg-cn',
      'link:identity',
      'link:billing',
      'link:drg-cn:throw',
      'close:drg-cn',
      'close:billing',
      'close:identity',
      'register:identity',
      'register:billing',
      'link:identity',
      'link:billing',
      'start:identity',
      'start:billing',
    ])
    // Lazy proxy acquired during fallback `link` throws MODULE_DISABLED because drg-cn was rolled back!
    expect(() => billingDrgProxy.ping()).toThrow(expect.objectContaining({ code: 'MODULE_DISABLED', status: 503 }))
    await safeLinkHost.shutdown()

    // Sub-case B: optional module fails in `start` -> already-started core/domain stop in reverse order before close, then rollback boots cleanly!
    const storeStart = new RuntimeAssemblyStore({ filePath: join(dir, 'start-rollback.json') })
    const startEvents: string[] = []
    storeStart.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'voice'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing'],
        verifiedAt: '2026-12-08T00:00:00.000Z',
      },
      now: () => new Date('2026-12-08T00:03:00.000Z'),
    }))

    const loaderFailInStart = new OptionalModuleLoader([
      ['voice', async () => stubModule('voice', {
        tier: 'optional',
        requires: ['identity'],
        register() {
          startEvents.push('register:voice')
          return {
            link() { startEvents.push('link:voice') },
            start() {
              startEvents.push('start:voice:throw')
              throw new Error('Voice upstream socket failed to start')
            },
            stop() { startEvents.push('stop:voice') },
            close() { startEvents.push('close:voice') },
          }
        },
      })],
    ])

    const safeStartHost = await ModuleHost.boot({
      modules: baseModules(startEvents),
      optionalLoader: loaderFailInStart,
      assemblyStore: storeStart,
      now: () => new Date('2026-12-08T00:04:00.000Z'),
    })

    expect(safeStartHost.safeMode).toBe(true)
    expect(safeStartHost.bootedModules).toEqual(['identity', 'billing'])
    expect(safeStartHost.lastBootRollback?.failedModuleId).toBe('voice')
    expect(safeStartHost.lastBootRollback?.reason).toBe('Voice upstream socket failed to start')
    expect(startEvents).toEqual([
      'register:identity',
      'register:billing',
      'register:voice',
      'link:identity',
      'link:billing',
      'link:voice',
      'start:identity',
      'start:billing',
      'start:voice:throw',
      'stop:voice',
      'stop:billing',
      'stop:identity',
      'close:voice',
      'close:billing',
      'close:identity',
      'register:identity',
      'register:billing',
      'link:identity',
      'link:billing',
      'start:identity',
      'start:billing',
    ])
    await safeStartHost.shutdown()
  })

  it('rejects activating unsupported-world modules and rejects live-capable modules referencing sandbox-only modules via requires, optionalConsumes, consumesPorts, or optionalPort()', async () => {
    const simOwnedPort = createPortToken<{ run(): void }>('case-simulation.sim', { owner: 'case-simulation' })
    const unownedSimPort = createPortToken<{ seed(): void }>('case-simulation.unowned')

    // 1. In worldMode: 'live', sandbox-only modules (case-simulation, agent-mirage) are refused.
    await expect(ModuleHost.boot({
      worldMode: 'live',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('case-simulation', { tier: 'domain', requires: ['identity'] }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'WORLD_NOT_SUPPORTED',
      moduleId: 'case-simulation',
      worldMode: 'live',
    })

    await expect(ModuleHost.boot({
      worldMode: 'live',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('agent-mirage', { tier: 'optional', requires: ['identity'] }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'WORLD_NOT_SUPPORTED',
      moduleId: 'agent-mirage',
      worldMode: 'live',
    })

    // 2. Live-capable module `requires` sandbox-only module -> rejected EVEN in sandbox mode!
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('case-simulation', { tier: 'domain', requires: ['identity'] }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity', 'case-simulation'] }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'agent-runtime',
      targetModuleId: 'case-simulation',
    })

    // 3. Live-capable module `optionalConsumes` sandbox-only module -> rejected EVEN when sandbox module is disabled/absent!
    await expect(ModuleHost.boot({
      worldMode: 'live',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity'], optionalConsumes: ['agent-mirage'] }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'agent-runtime',
      targetModuleId: 'agent-mirage',
    })

    // 4. Live-capable module `consumesPorts` pointing to sandbox-only port (via token.owner OR via provider's providesPorts) -> rejected!
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity'], consumesPorts: [simOwnedPort] }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'agent-runtime',
      targetModuleId: 'case-simulation',
      portId: 'case-simulation.sim',
    })

    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('case-simulation', {
          tier: 'domain',
          requires: ['identity'],
          providesPorts: [unownedSimPort],
          register(ctx) {
            ctx.ports.register(unownedSimPort, { seed: () => undefined }, { providerModuleId: 'case-simulation' })
          },
        }),
        stubModule('agent-runtime', {
          tier: 'domain',
          requires: ['identity'],
          consumesPorts: [unownedSimPort],
        }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'agent-runtime',
      targetModuleId: 'case-simulation',
      portId: 'case-simulation.unowned',
    })

    // 5. Live-capable module calling link ctx.optionalPort() on sandbox-only port -> rejected with CROSS_WORLD_DEPENDENCY!
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('voice', {
          tier: 'optional',
          requires: ['identity'],
          link(ctx) {
            ctx.optionalPort(simOwnedPort)
          },
        }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'voice',
      targetModuleId: 'case-simulation',
      portId: 'case-simulation.sim',
    })

    // 6. Live-capable modules boot cleanly in worldMode: 'live', and sandbox-only modules may depend on live-capable modules in 'sandbox'.
    const liveHost = await ModuleHost.boot({
      worldMode: 'live',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'], optionalConsumes: ['drg-cn'] }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity'] }),
      ],
    })
    expect(liveHost.worldMode).toBe('live')
    expect(liveHost.bootedModules).toEqual(['identity', 'billing', 'agent-runtime'])
    await liveHost.shutdown()

    const sandboxHost = await ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity'] }),
        stubModule('case-simulation', { tier: 'domain', requires: ['identity'] }),
        stubModule('agent-mirage', {
          tier: 'optional',
          requires: ['agent-runtime'],
          optionalConsumes: ['case-simulation', 'lakehouse'],
        }),
      ],
    })
    expect(sandboxHost.worldMode).toBe('sandbox')
    expect(sandboxHost.bootedModules).toEqual(['identity', 'case-simulation', 'agent-runtime', 'agent-mirage'])
    await sandboxHost.shutdown()
  })

  it('cleans up scoped link-phase inTransactionHooks and newly declared modules on Safe-Mode rollback and shutdown without disturbing pre-existing external hooks', async () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    const dir = makeTempDir('clinmesh-scoped-hooks-')
    try {
      applyMigrations(db)
      const uow = new SqliteUnitOfWork({ database: db })
      uow.workspaces.install({
        workspaceId: 'ws-scoped-hooks',
        epoch: 'epoch-1',
        scenarioId: 'scenario-1',
        scenarioRunId: 'run-1',
        workspaceName: 'Scoped Hooks Test Workspace',
      })

      const externalHook = createInTransactionHookToken<{ tag: string }>('diagnostics.external-pre', {
        publisherModuleId: 'diagnostics',
      })
      const billingHook = createInTransactionHookToken<{ tag: string }>('billing.link-scoped', {
        publisherModuleId: 'billing',
      })

      const observed: string[] = []
      // Pre-existing external composition-layer declarations & registration (must survive rollback AND host.shutdown()).
      uow.inTransactionHooks.declareModules([
        { id: 'diagnostics', layer: 2, publishesHooks: [externalHook] },
        { id: 'outpatient', layer: 2, subscribesHooks: [externalHook] },
      ])
      uow.inTransactionHooks.register(externalHook, {
        subscriberModuleId: 'outpatient',
        handler: payload => { observed.push(`external:${payload.tag}`) },
      })

      const store = new RuntimeAssemblyStore({ filePath: join(dir, 'scoped-hooks.json') })
      store.write(createDefaultRuntimeAssemblyProfile({
        enabledModules: ['identity', 'billing', 'inpatient', 'drg-cn'],
        lastKnownGood: {
          enabledModules: ['identity', 'billing', 'inpatient'],
          verifiedAt: '2026-12-08T01:00:00.000Z',
        },
        now: () => new Date('2026-12-08T01:01:00.000Z'),
      }))

      const optionalLoader = new OptionalModuleLoader([
        ['drg-cn', async () => stubModule('drg-cn', {
          tier: 'optional',
          requires: ['billing'],
          subscribesHooks: [billingHook],
          register() {
            return {
              link(ctx) {
                ctx.inTransactionHooks!.register(billingHook, {
                  subscriberModuleId: 'drg-cn',
                  handler: payload => { observed.push(`drg-zombie:${payload.tag}`) },
                })
              },
              start() {
                throw new Error('DRG engine crashed in start')
              },
            }
          },
        })],
      ])

      const safeHost = await ModuleHost.boot({
        unitOfWork: uow,
        assemblyStore: store,
        optionalLoader,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            publishesHooks: [billingHook],
          }),
          stubModule('inpatient', {
            tier: 'domain',
            requires: ['billing'],
            subscribesHooks: [billingHook],
            register() {
              return {
                link(ctx) {
                  ctx.kernel.inTransactionHooks!.register(billingHook, {
                    subscriberModuleId: 'inpatient',
                    handler: payload => { observed.push(`inpatient:${payload.tag}`) },
                  })
                },
              }
            },
          }),
        ],
      })

      expect(safeHost.safeMode).toBe(true)
      expect(safeHost.bootedModules).toEqual(['identity', 'billing', 'inpatient'])
      expect(uow.inTransactionHooks.hasModuleDeclaration('drg-cn')).toBe(false)
      expect(uow.inTransactionHooks.listenerCount(billingHook)).toBe(1)

      // Publish both hooks: external fires once, surviving inpatient fires ONCE (no duplicate from failed attempt), drg-cn zombie does NOT fire!
      uow.runInTransaction(() => {
        uow.inTransactionHooks.publish(externalHook, { tag: 'after-rollback' })
        uow.inTransactionHooks.publish(billingHook, { tag: 'after-rollback' })
      })
      expect(observed).toEqual([
        'external:after-rollback',
        'inpatient:after-rollback',
      ])

      // After host.shutdown(): host-wired hooks & newly declared modules are removed, external hook & declarations remain intact.
      await safeHost.shutdown()
      expect(uow.inTransactionHooks.listenerCount(billingHook)).toBe(0)
      expect(uow.inTransactionHooks.hasModuleDeclaration('billing')).toBe(false)
      expect(uow.inTransactionHooks.hasModuleDeclaration('inpatient')).toBe(false)
      expect(uow.inTransactionHooks.hasModuleDeclaration('diagnostics')).toBe(true)
      expect(uow.inTransactionHooks.hasModuleDeclaration('outpatient')).toBe(true)

      observed.length = 0
      uow.runInTransaction(() => {
        uow.inTransactionHooks.publish(externalHook, { tag: 'after-shutdown' })
      })
      expect(observed).toEqual(['external:after-shutdown'])
    } finally {
      db.close()
    }
  })

  it('handles frozen ports without Proxy invariant violations, re-resolves detached methods on unregister, and maps ModuleDisabledError to HTTP 503 in createApp', async () => {
    interface FrozenVoicePort {
      readonly engine: string
      ping(n: number): number
    }

    const frozenToken = createPortToken<FrozenVoicePort>('voice.frozen', { owner: 'voice' })
    const registry = new PortRegistry()
    const frozenTarget: FrozenVoicePort = Object.freeze({
      engine: 'bailian-realtime',
      ping(n: number): number {
        return n * 3
      },
    })
    registry.register(frozenToken, frozenTarget, { providerModuleId: 'voice' })

    const proxy = createLazyOptionalPortProxy(registry, frozenToken)
    expect(Object.keys(proxy)).toEqual(['engine', 'ping'])
    expect({ ...proxy }).toMatchObject({ engine: 'bailian-realtime' })
    expect(Object.getOwnPropertyDescriptor(proxy, 'engine')).toMatchObject({
      configurable: true,
      value: 'bailian-realtime',
    })

    // Destructured method works while registered, then deterministically throws MODULE_DISABLED after unregister!
    const { ping } = proxy
    expect(ping(4)).toBe(12)

    registry.unregister(frozenToken)
    expect(() => ping(4)).toThrow(ModuleDisabledError)
    expect(() => ping(4)).toThrow(expect.objectContaining({
      code: 'MODULE_DISABLED',
      status: 503,
      moduleId: 'voice',
      portId: 'voice.frozen',
    }))

    // createApp({ moduleHost }) maps a route throwing ModuleDisabledError to structured 503 + matching X-Correlation-Id.
    const disabledDrgToken = createPortToken<{ evaluate(): string }>('drg-cn.eval', { owner: 'drg-cn' })
    const host = await ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          optionalConsumes: ['drg-cn'],
          register(ctx) {
            let drgProxy!: { evaluate(): string }
            const router = new Hono()
            router.get('/estimate', c => c.json({ result: drgProxy.evaluate() }))
            router.get('/boom', () => {
              throw new Error('unexpected billing error')
            })
            ctx.mountRoutes('/api/billing', router)
            return {
              link(linkCtx) {
                drgProxy = linkCtx.optionalPort(disabledDrgToken)
              },
            }
          },
        }),
      ],
    })
    try {
      // Serving host.app directly maps ModuleDisabledError to structured 503 while preserving default propagation for other errors.
      const hostResponse = await host.app.request('/api/billing/estimate')
      expect(hostResponse.status).toBe(503)
      const hostCorrelationId = hostResponse.headers.get('X-Correlation-Id')
      expect(hostCorrelationId).toBeTruthy()
      expect(await hostResponse.json()).toMatchObject({
        error: {
          code: 'MODULE_DISABLED',
          correlationId: hostCorrelationId,
          message: expect.stringContaining('drg-cn'),
        },
      })
      const hostBoomResponse = await host.app.request('/api/billing/boom')
      expect(hostBoomResponse.status).toBe(500)

      const app = createApp({ moduleHost: host })
      const response = await app.request('/api/billing/estimate')
      expect(response.status).toBe(503)
      const headerCorrelationId = response.headers.get('X-Correlation-Id')
      expect(headerCorrelationId).toBeTruthy()
      expect(await response.json()).toMatchObject({
        error: {
          code: 'MODULE_DISABLED',
          correlationId: headerCorrelationId,
          message: expect.stringContaining('drg-cn'),
        },
      })
      // Unexpected errors on mounted module routes MUST still reach createApp()'s handleAppError (structured JSON INTERNAL_ERROR).
      const appBoomResponse = await app.request('/api/billing/boom')
      expect(appBoomResponse.status).toBe(500)
      const boomCorrelationId = appBoomResponse.headers.get('X-Correlation-Id')
      expect(boomCorrelationId).toBeTruthy()
      expect(await appBoomResponse.json()).toMatchObject({
        error: {
          code: 'INTERNAL_ERROR',
          correlationId: boomCorrelationId,
        },
      })
    } finally {
      await host.shutdown()
    }
  })

  it('preserves static optional lastKnownGood modules during rollback and preserves this binding on stop/close/shutdown', async () => {
    const dir = makeTempDir('clinmesh-static-opt-this-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'static-opt.json') })
    store.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'voice', 'lakehouse'],
      lastKnownGood: {
        enabledModules: ['identity', 'voice'],
        verifiedAt: '2026-12-08T02:00:00.000Z',
      },
      now: () => new Date('2026-12-08T02:01:00.000Z'),
    }))

    const lifecycleLog: string[] = []
    class StatefulInstance {
      readonly #name: string
      constructor(name: string) {
        this.#name = name
      }

      start(): void {
        lifecycleLog.push(`start:${this.#name}`)
      }

      stop(): void {
        lifecycleLog.push(`stop:${this.#name}`)
      }

      close(): void {
        lifecycleLog.push(`close:${this.#name}`)
      }
    }

    class LegacyShutdownInstance {
      readonly #name: string
      constructor(name: string) {
        this.#name = name
      }

      shutdown(): void {
        lifecycleLog.push(`shutdown:${this.#name}`)
      }
    }

    const optionalLoader = new OptionalModuleLoader([
      ['lakehouse', async () => stubModule('lakehouse', {
        tier: 'optional',
        requires: ['identity'],
        register() {
          return {
            start() {
              throw new Error('Lakehouse warehouse unavailable')
            },
          }
        },
      })],
    ])

    const safeHost = await ModuleHost.boot({
      assemblyStore: store,
      optionalLoader,
      // `voice` is provided statically (NOT in optionalLoader) and MUST survive Safe-Mode rollback!
      modules: [
        stubModule('identity', {
          tier: 'core',
          register: () => new StatefulInstance('identity'),
        }),
        stubModule('voice', {
          tier: 'optional',
          requires: ['identity'],
          register: () => new LegacyShutdownInstance('voice'),
        }),
      ],
    })

    expect(safeHost.safeMode).toBe(true)
    expect(safeHost.bootedModules).toEqual(['identity', 'voice'])
    expect(lifecycleLog).toEqual([
      'start:identity',
      'stop:identity',
      'shutdown:voice',
      'close:identity',
      'start:identity',
    ])

    lifecycleLog.length = 0
    await safeHost.shutdown()
    expect(lifecycleLog).toEqual([
      'stop:identity',
      'shutdown:voice',
      'close:identity',
    ])
  })

  it('hardens optionalPort cross-world checks, prioritizes CROSS_WORLD_DEPENDENCY over MISSING_DEPENDENCY, prunes sandbox lastKnownGood in live mode, and keeps mountRoutes idempotent & self-mount-safe', async () => {
    const simOwnedPort = createPortToken<{ sim(): void }>('case-simulation.hardened', { owner: 'case-simulation' })
    const unownedRegisteredPort = createPortToken<{ run(): void }>('shared.unowned-sim-registered')

    // 1. Passing a live `moduleId` override cannot bypass `token.owner` sandbox check!
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          link(ctx) {
            ctx.optionalPort(simOwnedPort, { moduleId: 'billing' })
          },
        }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'billing',
      targetModuleId: 'case-simulation',
      portId: 'case-simulation.hardened',
    })

    // 2. Passing an unknown `moduleId` to optionalPort() throws UNKNOWN_MODULE.
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          link(ctx) {
            ctx.optionalPort(unownedRegisteredPort, { moduleId: 'bogus-mod' as ClinMeshModuleId })
          },
        }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'UNKNOWN_MODULE',
      moduleId: 'billing',
      portId: 'shared.unowned-sim-registered',
    })

    // 3. Unowned token registered at runtime with sandbox `providerModuleId` (and not declared in providesPorts) is still caught!
    await expect(ModuleHost.boot({
      worldMode: 'sandbox',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('case-simulation', {
          tier: 'domain',
          requires: ['identity'],
          register(ctx) {
            ctx.ports.register(unownedRegisteredPort, { run: () => undefined }, { providerModuleId: 'case-simulation' })
          },
        }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          link(ctx) {
            ctx.optionalPort(unownedRegisteredPort)
          },
        }),
      ],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'billing',
      targetModuleId: 'case-simulation',
      portId: 'shared.unowned-sim-registered',
    })

    // 4. Live-capable module requiring disabled/absent sandbox-only module reports CROSS_WORLD_DEPENDENCY before MISSING_DEPENDENCY.
    expect(() => validateAndSortModules(
      [
        stubModule('identity', { tier: 'core' }),
        stubModule('agent-runtime', { tier: 'domain', requires: ['identity', 'case-simulation'] }),
      ],
      ['identity', 'agent-runtime'],
      { worldMode: 'live' },
    )).toThrow(expect.objectContaining({
      code: 'CROSS_WORLD_DEPENDENCY',
      moduleId: 'agent-runtime',
      targetModuleId: 'case-simulation',
    }))

    // 5. Under worldMode: 'live', Safe-Mode rollback prunes sandbox-only lastKnownGood entries without loading agent-mirage.
    const dir = makeTempDir('clinmesh-live-rollback-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'live-rollback.json') })
    store.write(createDefaultRuntimeAssemblyProfile({
      worldMode: 'live',
      enabledModules: ['identity', 'billing', 'voice'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing', 'case-simulation', 'agent-mirage'],
        verifiedAt: '2026-12-08T03:00:00.000Z',
      },
      now: () => new Date('2026-12-08T03:01:00.000Z'),
    }))
    const mirageLoaderSpy = vi.fn(async () => stubModule('agent-mirage', { tier: 'optional', requires: ['identity'] }))
    const liveLoader = new OptionalModuleLoader([
      ['agent-mirage', mirageLoaderSpy],
      ['voice', async () => stubModule('voice', {
        tier: 'optional',
        requires: ['identity'],
        register() {
          return {
            start() {
              throw new Error('Voice upstream failed in live')
            },
          }
        },
      })],
    ])

    const liveRollbackHost = await ModuleHost.boot({
      worldMode: 'live',
      assemblyStore: store,
      optionalLoader: liveLoader,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          register(ctx) {
            const router = new Hono()
            router.get('/ok', c => c.json({ live: true }))
            ctx.mountRoutes('/api/billing', router)
          },
        }),
        stubModule('case-simulation', { tier: 'domain', requires: ['identity'] }),
      ],
    })
    try {
      expect(liveRollbackHost.safeMode).toBe(true)
      expect(liveRollbackHost.worldMode).toBe('live')
      expect(liveRollbackHost.bootedModules).toEqual(['identity', 'billing'])
      expect(mirageLoaderSpy).not.toHaveBeenCalled()

      // 6. Self-mount and repeated mountRoutes() onto the same target Hono are safe no-ops.
      liveRollbackHost.mountRoutes(liveRollbackHost.app)
      const targetApp = new Hono()
      liveRollbackHost.mountRoutes(targetApp)
      liveRollbackHost.mountRoutes(targetApp)
      const okResp = await targetApp.request('/api/billing/ok')
      expect(okResp.status).toBe(200)
      expect(await okResp.json()).toEqual({ live: true })
    } finally {
      await liveRollbackHost.shutdown()
    }
  })

  it('runs post-start kernel startup tasks with atomic rollback on failure, idempotent stop, and reverse shutdown before module teardown', async () => {
    const events: string[] = []
    const host = await ModuleHost.boot({
      modules: [
        stubModule('identity', {
          tier: 'core',
          register() {
            events.push('identity:register')
            return {
              link() { events.push('identity:link') },
              start() { events.push('identity:start') },
              stop() { events.push('identity:stop') },
              close() { events.push('identity:close') },
            }
          },
        }),
        stubModule('billing', {
          tier: 'domain',
          requires: ['identity'],
          register() {
            events.push('billing:register')
            return {
              link() { events.push('billing:link') },
              start() { events.push('billing:start') },
              stop() { events.push('billing:stop') },
              close() { events.push('billing:close') },
            }
          },
        }),
      ],
      enabledModules: ['identity', 'billing'],
    })

    // 1. Mid-way startup failure unwinds already-started kernel tasks in reverse order immediately.
    expect(() => host.startKernelTasks([
      {
        name: 'task-a',
        start: () => {
          events.push('kernel:a:start')
          return () => { events.push('kernel:a:stop') }
        },
      },
      {
        name: 'task-b',
        start: () => {
          events.push('kernel:b:start')
          return () => { events.push('kernel:b:stop') }
        },
      },
      {
        name: 'task-fail',
        start: () => {
          events.push('kernel:fail:start')
          throw new Error('kernel startup boom')
        },
      },
    ])).toThrow('kernel startup boom')

    expect(events).toEqual([
      'identity:register',
      'billing:register',
      'identity:link',
      'billing:link',
      'identity:start',
      'billing:start',
      'kernel:a:start',
      'kernel:b:start',
      'kernel:fail:start',
      'kernel:b:stop',
      'kernel:a:stop',
    ])

    // 2. Healthy batches stop in reverse order via either the returned stop handle (idempotent) or host.shutdown() BEFORE module stop/close.
    events.length = 0
    const stopBatch1 = host.startKernelTasks([
      {
        name: 'timer-1',
        start: () => {
          events.push('timer-1:start')
          return () => { events.push('timer-1:stop') }
        },
      },
    ])
    host.startKernelTasks([
      {
        name: 'timer-2',
        start: () => {
          events.push('timer-2:start')
          return () => { events.push('timer-2:stop') }
        },
      },
      {
        name: 'timer-3',
        start: () => {
          events.push('timer-3:start')
          return () => { events.push('timer-3:stop') }
        },
      },
    ])

    stopBatch1()
    stopBatch1()
    await host.shutdown()

    expect(events).toEqual([
      'timer-1:start',
      'timer-2:start',
      'timer-3:start',
      'timer-1:stop',
      'timer-3:stop',
      'timer-2:stop',
      'billing:stop',
      'identity:stop',
      'billing:close',
      'identity:close',
    ])

    // 3. Starting kernel tasks after shutdown is rejected immediately without running any task.
    let lateStarted = false
    expect(() => host.startKernelTasks([
      {
        name: 'late-task',
        start: () => {
          lateStarted = true
        },
      },
    ])).toThrow(/after ModuleHost has shut down/)
    expect(lateStarted).toBe(false)
  })

  it('refuses boot fail-closed on FatalModuleConfigurationError from optional modules without Safe-Mode degradation and unwinds partial registrations in reverse order', async () => {
    const dir = makeTempDir('clinmesh-fatal-config-error-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'assembly.json') })
    store.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'drg-cn'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing'],
        verifiedAt: '2026-12-08T00:00:00.000Z',
      },
      now: () => new Date('2026-12-08T00:01:00.000Z'),
    }))

    const teardownEvents: string[] = []
    const rootCause = new Error('DRG manifest sha256 mismatch')

    // Case 1: FatalModuleConfigurationError thrown inside optional module register()
    let registerErr: unknown
    try {
      await ModuleHost.boot({
        assemblyStore: store,
        modules: [
          stubModule('identity', {
            tier: 'core',
            register() {
              teardownEvents.push('register:identity')
              return {
                close() {
                  teardownEvents.push('close:identity')
                },
              }
            },
          }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            register() {
              teardownEvents.push('register:billing')
              return {
                close() {
                  teardownEvents.push('close:billing')
                },
              }
            },
          }),
        ],
        optionalLoader: new OptionalModuleLoader([
          ['drg-cn', async () => stubModule('drg-cn', {
            tier: 'optional',
            requires: ['billing'],
            register() {
              teardownEvents.push('register:drg-cn')
              throw new FatalModuleConfigurationError('drg-cn', 'Invalid DRG rules review', { cause: rootCause })
            },
          })],
        ]),
        enabledModules: ['identity', 'billing', 'drg-cn'],
      })
    } catch (error) {
      registerErr = error
    }

    expect(registerErr).toBeInstanceOf(FatalModuleConfigurationError)
    expect(registerErr).toMatchObject({
      code: 'FATAL_MODULE_CONFIGURATION',
      moduleId: 'drg-cn',
      cause: rootCause,
    })
    expect(teardownEvents).toEqual([
      'register:identity',
      'register:billing',
      'register:drg-cn',
      'close:billing',
      'close:identity',
    ])

    // Case 2: FatalModuleConfigurationError thrown during optionalLoader resolution also refuses boot without Safe Mode
    await expect(ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['drg-cn', async () => {
          throw new FatalModuleConfigurationError('drg-cn', 'Invalid DRG rules during loader resolution', { cause: rootCause })
        }],
      ]),
      enabledModules: ['identity', 'billing', 'drg-cn'],
    })).rejects.toMatchObject({
      name: 'FatalModuleConfigurationError',
      code: 'FATAL_MODULE_CONFIGURATION',
      moduleId: 'drg-cn',
      cause: rootCause,
    })

    // Case 3: Another optional module (`voice`) fails loader resolution first, triggering rollback to
    // `lastKnownGood` which includes `drg-cn`; `FatalModuleConfigurationError` inside rollback `register()`
    // MUST still propagate fail-closed instead of degrading to core-only Safe Mode.
    const rollbackStore = new RuntimeAssemblyStore({ filePath: join(dir, 'rollback-fatal.json') })
    rollbackStore.write(createDefaultRuntimeAssemblyProfile({
      enabledModules: ['identity', 'billing', 'drg-cn', 'voice'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing', 'drg-cn'],
        verifiedAt: '2026-12-08T00:00:00.000Z',
      },
      now: () => new Date('2026-12-08T00:00:00.000Z'),
    }))
    await expect(ModuleHost.boot({
      assemblyStore: rollbackStore,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['voice', async () => {
          throw new Error('voice loader crashed before register')
        }],
        ['drg-cn', async () => stubModule('drg-cn', {
          tier: 'optional',
          requires: ['billing'],
          register() {
            throw new FatalModuleConfigurationError('drg-cn', 'Tampered DRG rules discovered during rollback register', { cause: rootCause })
          },
        })],
      ]),
      enabledModules: ['identity', 'billing', 'drg-cn', 'voice'],
    })).rejects.toMatchObject({
      name: 'FatalModuleConfigurationError',
      code: 'FATAL_MODULE_CONFIGURATION',
      moduleId: 'drg-cn',
      cause: rootCause,
    })

    // Case 4: `FatalModuleConfigurationError` thrown during rollback loader resolution also propagates fail-closed.
    await expect(ModuleHost.boot({
      assemblyStore: rollbackStore,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['voice', async () => {
          throw new Error('voice loader crashed before register')
        }],
        ['drg-cn', async () => {
          throw new FatalModuleConfigurationError('drg-cn', 'Tampered DRG rules discovered during rollback loader', { cause: rootCause })
        }],
      ]),
      enabledModules: ['identity', 'billing', 'drg-cn', 'voice'],
    })).rejects.toMatchObject({
      name: 'FatalModuleConfigurationError',
      code: 'FATAL_MODULE_CONFIGURATION',
      moduleId: 'drg-cn',
      cause: rootCause,
    })
  })

  it('hardens startKernelTasks against async/thenable returns, invalid return types, reentrant shutdown(), and multi-error stopBatch() diagnostics', async () => {
    const events: string[] = []
    const host = await ModuleHost.boot({
      modules: [stubModule('identity', { tier: 'core' })],
      enabledModules: ['identity'],
    })

    // Compile-time type guard: async tasks and non-sync return types are rejected statically.
    if (false as boolean) {
      // @ts-expect-error async kernel startup task must be rejected at compile time
      host.startKernelTasks([{ name: 'async-task', start: async () => undefined }])
      // @ts-expect-error non-function/non-void return must be rejected at compile time
      host.startKernelTasks([{ name: 'invalid-return', start: () => 123 }])
      // @ts-expect-error direct KernelStartupTask annotation must reject async start()
      const badDirectTask: KernelStartupTask = { name: 'direct-async', start: async () => undefined }
      void badDirectTask
    }

    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // 1. Runtime rejection of thenable / rejected Promise rolls back earlier tasks without UnhandledPromiseRejection.
      const asyncRuntimeTasks = [
        {
          name: 'sync-first',
          start: () => {
            events.push('sync-first:start')
            return () => { events.push('sync-first:stop') }
          },
        },
        {
          name: 'async-bad-task',
          start: (() => Promise.reject(new Error('rejected async kernel task'))) as unknown as () => () => void,
        },
      ]
      expect(() => host.startKernelTasks(asyncRuntimeTasks)).toThrow(
        /Kernel startup task "async-bad-task" must be synchronous/,
      )
      expect(events).toEqual(['sync-first:start', 'sync-first:stop'])
      await new Promise(resolveTick => setTimeout(resolveTick, 10))
      expect(unhandledRejections).toEqual([])

      // 2. Runtime rejection of invalid non-function/non-undefined return rolls back earlier tasks.
      events.length = 0
      const invalidReturnTasks = [
        {
          name: 'sync-before-invalid',
          start: () => {
            events.push('sync-before-invalid:start')
            return () => { events.push('sync-before-invalid:stop') }
          },
        },
        {
          name: 'number-return-task',
          start: (() => 42) as unknown as () => () => void,
        },
      ]
      expect(() => host.startKernelTasks(invalidReturnTasks)).toThrow(
        /Kernel startup task "number-return-task" must return a stop function or undefined/,
      )
      expect(events).toEqual(['sync-before-invalid:start', 'sync-before-invalid:stop'])

      // 3. stopBatch() removes disposers from host Set and reports failing task names in AggregateError.
      const errAlpha = new Error('alpha stop failure')
      const errBeta = new Error('beta stop failure')
      const stopFailingBatch = host.startKernelTasks([
        {
          name: 'timer-alpha',
          start: () => () => {
            events.push('timer-alpha:stop')
            throw errAlpha
          },
        },
        {
          name: 'timer-beta',
          start: () => () => {
            events.push('timer-beta:stop')
            throw errBeta
          },
        },
      ])
      events.length = 0
      let batchError: unknown
      try {
        stopFailingBatch()
      } catch (error) {
        batchError = error
      }
      expect(batchError).toBeInstanceOf(AggregateError)
      expect((batchError as AggregateError).message).toContain('timer-beta')
      expect((batchError as AggregateError).message).toContain('timer-alpha')
      expect((batchError as AggregateError).errors).toEqual([errBeta, errAlpha])
      expect(events).toEqual(['timer-beta:stop', 'timer-alpha:stop'])

      // Calling stopFailingBatch() again is a no-op, and subsequent shutdown() does NOT re-run removed disposers.
      events.length = 0
      expect(() => stopFailingBatch()).not.toThrow()
      expect(events).toEqual([])

      // 4. Reentrant shutdown() during startKernelTasks() unwinds started tasks in reverse and rejects.
      let shutdownPromise: Promise<void> | undefined
      expect(() => host.startKernelTasks([
        {
          name: 'before-reentrant-shutdown',
          start: () => {
            events.push('before-reentrant:start')
            return () => { events.push('before-reentrant:stop') }
          },
        },
        {
          name: 'triggers-reentrant-shutdown',
          start: () => {
            events.push('triggers-reentrant:start')
            shutdownPromise = host.shutdown()
            return () => { events.push('triggers-reentrant:stop') }
          },
        },
      ])).toThrow(/shut down during startup/)

      await shutdownPromise
      expect(events).toEqual([
        'before-reentrant:start',
        'triggers-reentrant:start',
        'triggers-reentrant:stop',
        'before-reentrant:stop',
      ])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await host.shutdown()
    }
  })

  it('preserves non-default v2 profile fields across normal boot and Safe-Mode rollback, and fails closed on options.worldMode mismatch', async () => {
    const dir = makeTempDir('clinmesh-host-v2-fields-')
    const filePath = join(dir, 'runtime-assembly.json')
    const store = new RuntimeAssemblyStore({ filePath })
    const customBindings = {
      'staff-identity': {
        provider: 'external-adapter' as const,
        accessLevel: 'L2-context-launch' as const,
        sourceLabelZh: '院内 SSO 拉起',
      },
      'diagnostic-report-feed': {
        provider: 'external-adapter' as const,
        accessLevel: 'L1-readonly' as const,
        sourceLabelZh: '院内 LIS 只读回传',
      },
      'external-clinical-write': {
        provider: 'external-adapter' as const,
        accessLevel: 'L3-controlled-write' as const,
        sourceLabelZh: '院内 HIS 受控回写',
      },
    }
    const seeded = createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'specialist-lite',
      paymentGatePolicy: 'external',
      capabilityBindings: customBindings,
      enabledModules: ['identity', 'billing'],
      lastKnownGood: {
        enabledModules: ['identity', 'billing'],
        verifiedAt: '2026-12-08T01:00:00.000Z',
      },
      now: () => new Date('2026-12-08T01:05:00.000Z'),
    })
    store.write(seeded)

    // 1. Normal boot preserves non-default v2 fields (`specialist-lite`, `external`, custom bindings).
    const normalHost = await ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      now: () => new Date('2026-12-08T01:10:00.000Z'),
    })
    try {
      expect(normalHost.worldMode).toBe('sandbox')
      expect(normalHost.activeProfile.capabilityScope).toBe('specialist-lite')
      expect(normalHost.activeProfile.paymentGatePolicy).toBe('external')
      expect(normalHost.activeProfile.capabilityBindings).toEqual(customBindings)
      expect(store.read()).toMatchObject({
        schemaVersion: 2,
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        capabilityBindings: customBindings,
      })
    } finally {
      await normalHost.shutdown()
    }

    // 2. Safe-Mode rollback ALSO preserves non-default v2 fields.
    store.update(current => ({
      ...current,
      enabledModules: ['identity', 'billing', 'voice'],
      updatedAt: '2026-12-08T01:15:00.000Z',
    }))
    const rollbackHost = await ModuleHost.boot({
      assemblyStore: store,
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['voice', async () => stubModule('voice', {
          tier: 'optional',
          requires: ['identity'],
          register() {
            throw new Error('voice adapter failed during boot')
          },
        })],
      ]),
      now: () => new Date('2026-12-08T01:20:00.000Z'),
    })
    try {
      expect(rollbackHost.safeMode).toBe(true)
      expect(rollbackHost.bootedModules).toEqual(['identity', 'billing'])
      expect(rollbackHost.activeProfile.capabilityScope).toBe('specialist-lite')
      expect(rollbackHost.activeProfile.paymentGatePolicy).toBe('external')
      expect(rollbackHost.activeProfile.capabilityBindings).toEqual(customBindings)
      expect(store.read()).toMatchObject({
        schemaVersion: 2,
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        capabilityBindings: customBindings,
      })
    } finally {
      await rollbackHost.shutdown()
    }

    // 3. Explicit `options.worldMode` disagreeing with persisted `assemblyStore` fails closed with WORLD_MODE_MISMATCH (no Safe Mode, no disk overwrite).
    const beforeMismatchDisk = readFileSync(filePath, 'utf8')
    await expect(ModuleHost.boot({
      assemblyStore: store,
      worldMode: 'live',
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', requires: ['identity'] }),
      ],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'sandbox'
    ))
    expect(readFileSync(filePath, 'utf8')).toBe(beforeMismatchDisk)

    // 4. Explicit `options.worldMode` disagreeing with explicit `options.profile` ALSO fails closed with WORLD_MODE_MISMATCH.
    await expect(ModuleHost.boot({
      profile: createDefaultRuntimeAssemblyProfile({
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity'],
        now: () => new Date('2026-12-08T01:25:00.000Z'),
      }),
      worldMode: 'sandbox',
      modules: [stubModule('identity', { tier: 'core' })],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'live'
    ))
  })

  it('derives inTransactionHooks from commands, rejects hook mismatches, binds link subscriber identity, fails closed when outpatient lacks hooks, and invokes stop() on mid-start failure', async () => {
    const db = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    try {
      const fhir = new FhirRepository(db)
      const commands = new CommandExecutor(db, fhir)
      const otherHooks = new InTransactionHookRegistry({ database: db })
      const billingHook = createInTransactionHookToken<{ id: string }>('billing.derived-hook', {
        publisherModuleId: 'billing',
      })

      // 1. Passing mismatched `inTransactionHooks` alongside `commands` fails closed with explicit configuration error.
      await expect(ModuleHost.boot({
        commands,
        inTransactionHooks: otherHooks,
        modules: [stubModule('identity', { tier: 'core' })],
      })).rejects.toThrow(/mismatched inTransactionHooks and commands\.inTransactionHooks/i)

      // 2. Passing ONLY `commands` automatically derives `commands.inTransactionHooks` into `ctx.kernel.inTransactionHooks`.
      let derivedObserved = false
      const derivedHost = await ModuleHost.boot({
        commands,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            publishesHooks: [billingHook],
          }),
          stubModule('inpatient', {
            tier: 'domain',
            requires: ['billing'],
            subscribesHooks: [billingHook],
            link(ctx) {
              expect(ctx.kernel.inTransactionHooks).toBeDefined()
              ctx.kernel.inTransactionHooks!.register(billingHook, {
                subscriberModuleId: 'inpatient',
                handler: () => { derivedObserved = true },
              })
            },
          }),
        ],
      })
      try {
        expect(commands.inTransactionHooks.listenerCount(billingHook)).toBe(1)
        db.driver.transaction(() => {
          commands.inTransactionHooks.publish(billingHook, { id: 'evt-1' })
        }).immediate()
        expect(derivedObserved).toBe(true)
      } finally {
        await derivedHost.shutdown()
      }

      // 3. Per-module scoped link proxy rejects subscriber-ID spoofing (`SUBSCRIBER_MISMATCH`) when module A claims to register as module B.
      await expect(ModuleHost.boot({
        commands,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            publishesHooks: [billingHook],
          }),
          stubModule('inpatient', {
            tier: 'domain',
            requires: ['billing'],
            subscribesHooks: [billingHook],
          }),
          stubModule('outpatient', {
            tier: 'domain',
            requires: ['billing'],
            subscribesHooks: [billingHook],
            link(ctx) {
              ctx.kernel.inTransactionHooks!.register(billingHook, {
                subscriberModuleId: 'inpatient',
                handler: () => undefined,
              })
            },
          }),
        ],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof InTransactionHookError
        && error.code === 'SUBSCRIBER_MISMATCH'
      ))

      // 4. Outpatient module link() fails closed when `kernel.inTransactionHooks` is absent.
      const dummyOutpatientPorts = new PortRegistry()
      dummyOutpatientPorts.register(IDENTITY_PORT, {} as IdentityPort, { providerModuleId: 'identity' })
      dummyOutpatientPorts.register(HOSPITAL_CATALOG_PORT, {} as HospitalCatalogPort, { providerModuleId: 'hospital-catalog' })
      dummyOutpatientPorts.register(CLINICAL_EVIDENCE_PORT, {} as ClinicalEvidencePort, { providerModuleId: 'clinical-evidence' })
      const dummyOutpatientDef = createOutpatientModule({
        outpatient: {} as OutpatientPort,
      })
      const dummyOutpatientInstance = await dummyOutpatientDef.register({
        moduleId: 'outpatient',
        worldMode: 'sandbox',
        kernel: { outbox: new OutboxHandlerRegistry() },
        ports: dummyOutpatientPorts,
        outbox: new OutboxHandlerRegistry(),
        mountRoutes: () => undefined,
        registerHealthCheck: () => undefined,
      })
      await expect(Promise.resolve().then(() => (dummyOutpatientInstance && 'link' in dummyOutpatientInstance ? dummyOutpatientInstance.link : dummyOutpatientDef.link)?.({
        moduleId: 'outpatient',
        worldMode: 'sandbox',
        bootedModules: ['outpatient'],
        kernel: { outbox: new OutboxHandlerRegistry() },
        ports: dummyOutpatientPorts,
        outbox: new OutboxHandlerRegistry(),
        isModuleEnabled: () => false,
        optionalPort: <T extends object>() => ({} as T),
        registerHealthCheck: () => undefined,
      }))).rejects.toThrow(/requires kernel\.inTransactionHooks/i)

      // 5. Mid-start failure invokes idempotent `stop()` on the failing module itself to release partial handles.
      let handleActive = false
      let stopCalls = 0
      await expect(ModuleHost.boot({
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            register() {
              return {
                start() {
                  handleActive = true
                  throw new Error('Partial startup handle failed mid-start')
                },
                stop() {
                  stopCalls += 1
                  handleActive = false
                },
              }
            },
          }),
        ],
      })).rejects.toThrow('Partial startup handle failed mid-start')
      expect(stopCalls).toBe(1)
      expect(handleActive).toBe(false)

      // 6. Scoped link proxy ALSO intercepts unregisterByModule() and undeclareModule() cross-module spoofing with SUBSCRIBER_MISMATCH.
      await expect(ModuleHost.boot({
        commands,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            publishesHooks: [billingHook],
          }),
          stubModule('inpatient', {
            tier: 'domain',
            requires: ['billing'],
            subscribesHooks: [billingHook],
            link(ctx) {
              ctx.kernel.inTransactionHooks!.register(billingHook, {
                subscriberModuleId: 'inpatient',
                handler: () => undefined,
              })
            },
          }),
          stubModule('outpatient', {
            tier: 'domain',
            requires: ['inpatient'],
            link(ctx) {
              ctx.kernel.inTransactionHooks!.unregisterByModule('inpatient')
            },
          }),
        ],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof InTransactionHookError
        && error.code === 'SUBSCRIBER_MISMATCH'
      ))

      await expect(ModuleHost.boot({
        commands,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('billing', {
            tier: 'domain',
            requires: ['identity'],
            publishesHooks: [billingHook],
          }),
          stubModule('outpatient', {
            tier: 'domain',
            requires: ['billing'],
            link(ctx) {
              ctx.kernel.inTransactionHooks!.undeclareModule('billing')
            },
          }),
        ],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof InTransactionHookError
        && error.code === 'SUBSCRIBER_MISMATCH'
      ))

      // 7. buildKernelServices rejects mismatched businessClock / inTransactionHooks passed indirectly via unitOfWork vs unitOfWork.commands.
      const workspaces = new WorkspaceRepository(db)
      const mismatchedClockUow: UnitOfWork = {
        database: db,
        fhir,
        workspaces,
        commands,
        businessClock: new VirtualBusinessClock(db),
        inTransactionHooks: commands.inTransactionHooks,
        inTransaction: () => db.driver.inTransaction,
        runInTransaction: work => work(),
        runSilentPreview: work => ({ collectedOnCommitCallbacks: [], result: work() }),
      }
      await expect(ModuleHost.boot({
        unitOfWork: mismatchedClockUow,
        modules: [stubModule('identity', { tier: 'core' })],
      })).rejects.toThrow(/mismatched businessClock and commands\.businessClock/i)

      const mismatchedHooksUow: UnitOfWork = {
        database: db,
        fhir,
        workspaces,
        commands,
        businessClock: commands.businessClock,
        inTransactionHooks: otherHooks,
        inTransaction: () => db.driver.inTransaction,
        runInTransaction: work => work(),
        runSilentPreview: work => ({ collectedOnCommitCallbacks: [], result: work() }),
      }
      await expect(ModuleHost.boot({
        unitOfWork: mismatchedHooksUow,
        modules: [stubModule('identity', { tier: 'core' })],
      })).rejects.toThrow(/mismatched inTransactionHooks and commands\.inTransactionHooks/i)

      // 8. Safe-mode rollback fails closed with ModuleGraphError('MISSING_DEPENDENCY') if pruning a failed optional module
      //    would drop a mandatory core/domain module.
      const dir = makeTempDir('clinmesh-rollback-mandatory-pruned-')
      const rollbackStore = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })
      rollbackStore.write(createDefaultRuntimeAssemblyProfile({
        enabledModules: ['identity', 'inpatient', 'drg-cn'],
        now: () => new Date('2026-12-08T04:00:00.000Z'),
      }))
      await expect(ModuleHost.boot({
        assemblyStore: rollbackStore,
        modules: [
          stubModule('identity', { tier: 'core' }),
          stubModule('inpatient', { tier: 'domain', requires: ['identity', 'drg-cn'] }),
        ],
        optionalLoader: new OptionalModuleLoader([
          ['drg-cn', async () => stubModule('drg-cn', {
            tier: 'optional',
            requires: ['identity'],
            register() {
              throw new Error('Optional drg-cn failed during register')
            },
          })],
        ]),
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof ModuleGraphError
        && error.code === 'MISSING_DEPENDENCY'
        && error.moduleId === 'inpatient'
        && error.missingDependencies?.includes('drg-cn') === true
      ))
    } finally {
      db.close()
    }
  })
})
