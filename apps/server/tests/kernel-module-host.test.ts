import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createApp } from '../src/app.ts'
import {
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_IDS,
  DomainEventBus,
  DomainEventBusError,
  MODULE_LAYER_MAP,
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
  applyMigrations,
  createDefaultRuntimeAssemblyProfile,
  createPortToken,
  defineDomainEvent,
  diffAssemblyChanges,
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
  type ModuleDefinition,
  type RuntimeAssemblyProfile,
} from '../src/kernel/index.ts'
import {
  CANONICAL_MODULE_CATALOG,
  assemblyProfileUpdateRequestSchema,
} from '../src/modules/data-governance/index.ts'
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
      'doctor_recommendation_state',
      'doctor_recommendation_execution',
      'doctor_recommendation_execution_plan',
      'doctor_recommendation_execution_unit',
      'doctor_recommendation_execution_continue',
    ]) {
      expect(getTableOwner(table)).toBe('outpatient')
    }

    expect(getTablesByOwner('cds')).toEqual([
      'bedside_questionnaire_answers',
      'clinical_quality_override',
      'clinical_risk_assessment',
      'inpatient_guideline_advice',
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

describe('DomainEventBus and OutboxHandlerRegistry', () => {
  it('rejects duplicate registerEvent registrations and validates/delivers typed domain events', async () => {
    const fixedNow = () => new Date('2026-12-01T10:00:00.000Z')
    const bus = new DomainEventBus({ now: fixedNow })

    const labReported = defineDomainEvent(
      'diagnostics.lab.reported',
      z.object({ requestId: z.string().min(1), abnormalCount: z.number().int().nonnegative() }),
      { producerModuleId: 'diagnostics' },
    )

    bus.registerEvent(labReported)
    expect(() => bus.registerEvent(labReported)).toThrow(
      expect.objectContaining({ code: 'EVENT_ALREADY_REGISTERED', kind: 'diagnostics.lab.reported' }),
    )

    const received: Array<{ requestId: string; occurredAt: string; workspaceId?: string }> = []
    const unsub1 = bus.subscribe(labReported, (event) => {
      received.push({
        requestId: event.payload.requestId,
        occurredAt: event.occurredAt,
        ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
      })
    }, { subscriberModuleId: 'outpatient' })

    bus.subscribe(labReported, () => {
      throw new Error('secondary handler failure')
    }, { subscriberModuleId: 'cds' })

    const isolated = await bus.emit(
      labReported,
      { requestId: 'req-1', abnormalCount: 2 },
      { metadata: { workspaceId: 'ws-1', epoch: 'epoch-1' }, isolateErrors: true },
    )
    expect(isolated.deliveredCount).toBe(1)
    expect(isolated.errors.length).toBe(1)
    expect(isolated.errors[0]?.subscriberModuleId).toBe('cds')
    expect(received).toEqual([
      { requestId: 'req-1', occurredAt: '2026-12-01T10:00:00.000Z', workspaceId: 'ws-1' },
    ])

    // Invalid payload fails Zod validation before reaching handlers.
    await expect(
      bus.emitByKind('diagnostics.lab.reported', { requestId: '', abnormalCount: -1 }),
    ).rejects.toThrow(DomainEventBusError)

    expect(bus.unsubscribeByModule('cds')).toBe(1)
    expect(bus.listenerCount('diagnostics.lab.reported')).toBe(1)
    unsub1()
    expect(bus.listenerCount('diagnostics.lab.reported')).toBe(0)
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
    const valid = runtimeAssemblyProfileSchema.parse({
      schemaVersion: 1,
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
      updatedAt: '2026-12-01T11:01:00.000Z',
    })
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
    const base: RuntimeAssemblyProfile = runtimeAssemblyProfileSchema.parse({
      schemaVersion: 1,
      enabledModules: ['identity', 'billing'],
      activatedPacks: {
        environmentBundle: 'bundle-v1',
        hospitalConfig: 'hosp-v1',
        reference: 'ref-v1',
        casePacks: ['case-a', 'case-b'],
      },
      updatedAt: '2026-12-01T11:00:00.000Z',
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
    dependsOn?: readonly ClinMeshModuleId[]
    layer?: 1 | 2 | 3 | 4
    ownedTables?: readonly string[]
    providesPorts?: ModuleDefinition['providesPorts']
    consumesPorts?: ModuleDefinition['consumesPorts']
    register?: ModuleDefinition['register']
  } = {},
): ModuleDefinition {
  return {
    id,
    layer: options.layer ?? MODULE_LAYER_MAP[id],
    tier: options.tier ?? 'domain',
    dependsOn: options.dependsOn ?? [],
    ...(options.ownedTables === undefined ? {} : { ownedTables: options.ownedTables }),
    ...(options.providesPorts === undefined ? {} : { providesPorts: options.providesPorts }),
    ...(options.consumesPorts === undefined ? {} : { consumesPorts: options.consumesPorts }),
    register: options.register ?? (() => undefined),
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
      stubModule('agent-runtime', { tier: 'domain', dependsOn: ['case-simulation', 'outpatient'], ownedTables: ['agent_artifacts'] }),
      stubModule('case-simulation', { tier: 'domain', dependsOn: ['outpatient'], ownedTables: ['synthetic_case_truth'] }),
      stubModule('outpatient', { tier: 'domain', dependsOn: ['identity', 'billing'], ownedTables: ['outpatient_case'] }),
      stubModule('drg-cn', { tier: 'optional', dependsOn: ['billing'], ownedTables: ['inpatient_drg_review'] }),
      stubModule('billing', { tier: 'domain', dependsOn: ['identity'], ownedTables: ['charge_record'] }),
      stubModule('identity', { tier: 'core', dependsOn: [], ownedTables: ['user'] }),
    ]

    const sorted = validateAndSortModules(definitions, [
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
    ])
  })

  it('detects cyclic dependencies, missing dependencies, upward/non-canonical layer violations, and ownedTables mismatches', () => {
    const cyclic = [
      stubModule('billing', { dependsOn: ['outpatient'] }),
      stubModule('outpatient', { dependsOn: ['billing'] }),
    ]
    expect(() => validateAndSortModules(cyclic, ['billing', 'outpatient']))
      .toThrow(expect.objectContaining({ code: 'CYCLIC_DEPENDENCY' }))

    const missingDep = [
      stubModule('identity', { tier: 'core' }),
      stubModule('drg-cn', { tier: 'optional', dependsOn: ['billing'] }),
    ]
    expect(() => validateAndSortModules(missingDep, ['identity', 'drg-cn']))
      .toThrow(expect.objectContaining({
        code: 'MISSING_DEPENDENCY',
        moduleId: 'drg-cn',
        missingDependencies: ['billing'],
      }))

    const upward = [
      stubModule('identity', { tier: 'core', layer: 1, dependsOn: ['billing'] }),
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
      stubModule('billing', { tier: 'domain', dependsOn: ['identity'] }),
      stubModule('drg-cn', { tier: 'optional', dependsOn: ['billing'] }),
      stubModule('case-simulation', { tier: 'domain', dependsOn: ['drg-cn'] }),
      stubModule('voice', { tier: 'optional', dependsOn: ['identity'] }),
    ]
    const enabled: ClinMeshModuleId[] = ['identity', 'billing', 'drg-cn', 'case-simulation', 'voice']

    expect(validateToggleOff(definitions, enabled, 'identity')).toEqual({
      canDisable: false,
      targetId: 'identity',
      reason: 'core-module',
      dependentModules: ['billing', 'case-simulation', 'drg-cn', 'voice'],
      dependentChains: [
        ['identity', 'billing', 'drg-cn', 'case-simulation'],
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
          dependsOn: ['identity'],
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
          dependsOn: ['identity'],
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
      dependsOn: ['identity'],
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
        dependsOn: ['identity'],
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
        dependsOn: [],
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
        dependsOn: ['identity'],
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
        dependsOn: ['identity'],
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
        dependsOn: ['identity'],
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
    store.write({
      schemaVersion: 1,
      enabledModules: ['identity', 'lakehouse', 'agent-mirage'],
      activatedPacks: {},
      lastKnownGood: {
        enabledModules: ['identity', 'lakehouse', 'agent-mirage'],
        verifiedAt: '2026-12-01T13:30:00.000Z',
      },
      updatedAt: '2026-12-01T13:30:00.000Z',
    })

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
        dependsOn: ['lakehouse'],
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
    storeB.write({
      schemaVersion: 1,
      enabledModules: ['identity', 'billing', 'lakehouse', 'agent-mirage'],
      activatedPacks: {},
      lastKnownGood: {
        enabledModules: ['identity', 'billing', 'lakehouse', 'agent-mirage'],
        verifiedAt: '2026-12-01T13:30:00.000Z',
      },
      updatedAt: '2026-12-01T13:30:00.000Z',
    })

    const loaderFailOnRegister = new OptionalModuleLoader([
      ['lakehouse', async () => stubModule('lakehouse', {
        tier: 'optional',
        dependsOn: ['identity'],
        register() {
          throw new Error('Lakehouse parquet directory unreadable')
        },
      })],
      ['agent-mirage', async () => stubModule('agent-mirage', {
        tier: 'optional',
        dependsOn: ['lakehouse'],
      })],
    ])

    const safeHostAfterRegisterFail = await ModuleHost.boot({
      modules: [
        stubModule('identity', { tier: 'core' }),
        stubModule('billing', { tier: 'domain', dependsOn: ['identity'] }),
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

  it('rolls back on optional loader import failure and falls back to core-only when no lastKnownGood exists', async () => {
    const dir = makeTempDir('clinmesh-rollback-load-')
    const store = new RuntimeAssemblyStore({ filePath: join(dir, 'runtime-assembly.json') })

    store.write({
      schemaVersion: 1,
      enabledModules: ['identity', 'billing', 'lakehouse'],
      activatedPacks: {},
      updatedAt: '2026-12-01T14:00:00.000Z',
    })

    const modules: ModuleDefinition[] = [
      stubModule('identity', { tier: 'core' }),
      stubModule('billing', { tier: 'domain', dependsOn: ['identity'] }),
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
    expect(host.bootedModules).toEqual(['identity'])
    expect(host.lastBootRollback).toEqual({
      failedModuleId: 'lakehouse',
      reason: 'Cannot find package duckdb',
      rolledBackAt: '2026-12-01T14:01:00.000Z',
      attemptedModules: ['identity', 'billing', 'lakehouse'],
    })
    expect(store.read()?.enabledModules).toEqual(['identity'])
    expect(store.read()?.lastBootRollback?.failedModuleId).toBe('lakehouse')
    await host.shutdown()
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
  it('declares all 16 L1-L4 modules with canonical layers, tiers, worlds, experimental flag, and disabled route prefixes', () => {
    expect(CLINMESH_MODULE_CATALOG).toHaveLength(16)
    expect(CLINMESH_MODULE_CATALOG.map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'cds',
      'diagnostics',
      'pharmacy',
      'billing',
      'drg-cn',
      'outpatient',
      'inpatient',
      'case-simulation',
      'agent-runtime',
      'voice',
      'fhir-interop',
      'lakehouse',
      'agent-mirage',
    ])

    const byId = new Map(CLINMESH_MODULE_CATALOG.map(entry => [entry.id, entry]))

    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 1).map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 2).map(entry => entry.id)).toEqual([
      'cds',
      'diagnostics',
      'pharmacy',
      'billing',
      'drg-cn',
      'outpatient',
      'inpatient',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 3).map(entry => entry.id)).toEqual([
      'case-simulation',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.layer === 4).map(entry => entry.id)).toEqual([
      'agent-runtime',
      'voice',
      'fhir-interop',
      'lakehouse',
      'agent-mirage',
    ])

    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.tier === 'core').map(entry => entry.id)).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.tier === 'optional').map(entry => entry.id)).toEqual([
      'drg-cn',
      'voice',
      'fhir-interop',
      'lakehouse',
      'agent-mirage',
    ])
    expect(CLINMESH_MODULE_CATALOG.filter(entry => entry.experimental === true).map(entry => entry.id)).toEqual([
      'agent-mirage',
    ])

    // Only case-simulation and agent-mirage are sandbox-only; the remaining 14 support sandbox + live.
    expect(
      CLINMESH_MODULE_CATALOG
        .filter(entry => !entry.worlds.includes('live'))
        .map(entry => entry.id),
    ).toEqual(['case-simulation', 'agent-mirage'])
    for (const entry of CLINMESH_MODULE_CATALOG) {
      expect(entry.worlds).toContain('sandbox')
    }

    const nonOptionalModules = CLINMESH_MODULE_CATALOG.filter(entry => entry.tier !== 'optional')
    expect(nonOptionalModules).toHaveLength(11)
    for (const entry of nonOptionalModules) {
      expect(entry.disabledRoutePrefixes, entry.id).toEqual([])
    }

    expect(byId.get('drg-cn')?.disabledRoutePrefixes).toEqual([
      '/api/his/v1/inpatient/admissions/:admissionId/drg/*',
    ])
    expect(byId.get('voice')?.disabledRoutePrefixes).toEqual(['/api/voice/*'])
    expect(byId.get('fhir-interop')?.disabledRoutePrefixes).toEqual(['/fhir/R5/*'])
    expect(byId.get('lakehouse')?.disabledRoutePrefixes).toEqual(['/api/data/v1/lakehouse/*'])
    expect(byId.get('agent-mirage')?.disabledRoutePrefixes).toEqual(['/api/agent/mirage/*'])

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

    expect(assemblyProfileUpdateRequestSchema.safeParse({
      enabledModules: CLINMESH_MODULE_CATALOG.map(entry => entry.id),
    }).success).toBe(true)
    expect(assemblyProfileUpdateRequestSchema.safeParse({
      enabledModules: ['nonexistent-module'],
    }).success).toBe(false)
  })

  it('derives all 5 disabled optional module 503 guards in createApp from CLINMESH_MODULE_CATALOG', async () => {
    const hostWithoutOptional = await ModuleHost.boot({
      modules: [stubModule('identity', { tier: 'core' })],
    })
    try {
      const app = createApp({ moduleHost: hostWithoutOptional })
      const disabledSamples: ReadonlyArray<readonly [ClinMeshModuleId, string]> = [
        ['drg-cn', '/api/his/v1/inpatient/admissions/adm-1/drg/review'],
        ['voice', '/api/voice/config'],
        ['fhir-interop', '/fhir/R5/metadata'],
        ['lakehouse', '/api/data/v1/lakehouse/status'],
        ['agent-mirage', '/api/agent/mirage/v1/status'],
      ]
      for (const [moduleId, path] of disabledSamples) {
        const response = await app.request(path)
        expect(response.status, `${moduleId} ${path}`).toBe(503)
        expect(await response.json()).toMatchObject({
          error: {
            code: 'MODULE_DISABLED',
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
          dependsOn: ['identity'],
          register(context) {
            const router = new Hono()
            router.get('/api/voice/config', c => c.json({ ok: true }))
            context.mountRoutes('/', router)
          },
        }),
      ],
    })
    try {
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
