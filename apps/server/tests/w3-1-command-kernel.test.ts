import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AuditQuery,
  CommandExecutor,
  CommandNotPreviewableError,
  FhirRepository,
  InTransactionHookError,
  InTransactionHookRegistry,
  OutboxRepository,
  SqliteUnitOfWork,
  UnmanagedCommandTransactionError,
  VirtualBusinessClock,
  WorkspaceRepository,
  applyMigrations,
  canonicalJsonHash,
  canonicalStateHash,
  computeAuditEntryHash,
  createInTransactionHookToken,
  expectedSchemaVersion,
  openClinMeshDatabase,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandEffect,
  type OuterTransactionPostCommitSink,
} from '../src/kernel/index.ts'
import {
  backupDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'

const countRowSchema = z.object({ count: z.number().int().nonnegative() })
const tableColumnSchema = z.array(z.object({
  dflt_value: z.string().nullable(),
  name: z.string(),
  notnull: z.number().int(),
}))

function createKernelHarness(options: {
  readonly databasePath: string
  readonly now?: () => Date
  readonly onOutboxWakeup?: () => void
}) {
  const now = options.now ?? (() => new Date('2026-12-09T06:00:00.000Z'))
  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: options.databasePath,
  })
  applyMigrations(database)
  const scope = { epoch: 'epoch-w3-1', workspaceId: 'workspace-w3-1' } as const
  new WorkspaceRepository(database).install({
    ...scope,
    scenarioId: 'w3-1-command-kernel',
    scenarioRunId: 'run-w3-1',
    workspaceName: '内核扩展测试工作区',
  })
  const businessClock = new VirtualBusinessClock(database)
  businessClock.state.seedEpochState({
    ...scope,
    deterministicSeed: 20261209,
    initialStateHash: 'a'.repeat(64),
    scenarioId: 'w3-1-command-kernel',
    scenarioRunId: 'run-w3-1',
    virtualTime: '2026-12-09T09:00:00+08:00',
  })
  const fhir = new FhirRepository(database, { now })
  const inTransactionHooks = new InTransactionHookRegistry({ database })
  const commands = new CommandExecutor(database, fhir, {
    businessClock,
    inTransactionHooks,
    now,
    ...(options.onOutboxWakeup === undefined ? {} : { onOutboxWakeup: options.onOutboxWakeup }),
  })
  const uow = new SqliteUnitOfWork({
    businessClock,
    commands,
    database,
    fhir,
    inTransactionHooks,
    now,
  })
  const actor: ActorContext = {
    ...scope,
    actorId: 'actor-doctor-w3',
    organizationId: 'org-clinmesh',
    practitionerId: 'practitioner-doctor-w3',
    practitionerRoleId: 'role-outpatient-a',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-w3-1',
  }
  return { actor, businessClock, commands, database, fhir, inTransactionHooks, scope, uow }
}

function tableCount(database: ClinMeshDatabase, table: string): number {
  return countRowSchema.parse(
    database.driver.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get(),
  ).count
}

describe('Preview W3-1 CommandExecutor kernel extensions', () => {
  const temporaryDirectories: string[] = []
  const openDatabases: ClinMeshDatabase[] = []

  afterEach(async () => {
    while (openDatabases.length > 0) {
      const db = openDatabases.pop()!
      if (db.driver.open) db.close()
    }
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { force: true, recursive: true })))
  })

  describe('1. Nested SAVEPOINT execution and post-commit deferral', () => {
    it('executes multiple commands in nested SAVEPOINTs inside SqliteUnitOfWork and flushes callbacks/listeners/outbox only after outer COMMIT', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-nested-commit-'))
      temporaryDirectories.push(directory)
      const events: string[] = []
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
        onOutboxWakeup: () => { events.push('outbox:wakeup') },
      })
      openDatabases.push(harness.database)

      const listenerEffects: CommandEffect[][] = []
      harness.commands.subscribe((_ctx, effects) => {
        events.push(`listener:${effects.map(item => item.reference).join(',')}`)
        listenerEffects.push(effects)
      })

      const result = harness.uow.runInTransaction(() => {
        const step1 = harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ patientId: z.string() }),
          expectedVersions: {},
          idempotencyKey: 'nested-commit-step-1',
          input: { step: 1 },
          operation: 'clinical-document.save-draft',
        }, (tx) => {
          const patient = tx.fhir.create(harness.scope, {
            id: 'patient-nested-1',
            name: [{ text: '嵌套提交甲' }],
            resourceType: 'Patient',
          })
          tx.enqueue({
            dedupKey: 'nested-outbox-1',
            kind: 'nested.step1',
            payload: { patientId: patient.id },
          })
          tx.onCommit(() => { events.push('onCommit:step1') })
          return {
            data: { patientId: patient.id },
            effects: [{ kind: 'created', reference: `Patient/${patient.id}`, versionId: '1' }],
          }
        })

        // 外层尚未提交时，步骤 1 的提交后回调、监听器与 Outbox 唤醒均不得触发
        expect(events).toEqual([])
        expect(harness.uow.inTransaction()).toBe(true)

        const step2 = harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ encounterId: z.string() }),
          expectedVersions: { 'Patient/patient-nested-1': '1' },
          idempotencyKey: 'nested-commit-step-2',
          input: { step: 2 },
          operation: 'encounter.confirm-diagnosis',
        }, (tx) => {
          // 步骤 2 可读到步骤 1 未提交的写入
          const existing = tx.fhir.read(harness.scope, 'Patient', 'patient-nested-1')
          expect(existing.id).toBe('patient-nested-1')
          const encounter = tx.fhir.create(harness.scope, {
            id: 'encounter-nested-1',
            resourceType: 'Encounter',
            status: 'in-progress',
          })
          tx.onCommit(() => { events.push('onCommit:step2') })
          return {
            data: { encounterId: encounter.id },
            effects: [{ kind: 'created', reference: `Encounter/${encounter.id}`, versionId: '1' }],
          }
        })

        expect(events).toEqual([])
        return { step1, step2 }
      })

      expect(harness.uow.inTransaction()).toBe(false)
      expect(result.step1.data.patientId).toBe('patient-nested-1')
      expect(result.step2.data.encounterId).toBe('encounter-nested-1')
      expect(events).toEqual([
        'onCommit:step1',
        'onCommit:step2',
        'listener:Patient/patient-nested-1',
        'listener:Encounter/encounter-nested-1',
        'outbox:wakeup',
      ])
      expect(listenerEffects).toHaveLength(2)
      expect(harness.fhir.read(harness.scope, 'Patient', 'patient-nested-1').id).toBe('patient-nested-1')
      expect(harness.fhir.read(harness.scope, 'Encounter', 'encounter-nested-1').id).toBe('encounter-nested-1')
      expect(new OutboxRepository(harness.database).list(harness.scope)).toHaveLength(1)
      expect(new AuditQuery(harness.database).list(harness.scope)).toHaveLength(2)
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toEqual({
        count: 2,
        headHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        ok: true,
      })
    })

    it('rolls back all nested writes and discards deferred callbacks, listeners, and outbox wakeups without standalone failed attempt rows on failure', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-nested-rollback-'))
      temporaryDirectories.push(directory)
      const fired: string[] = []
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
        onOutboxWakeup: () => { fired.push('outbox:wakeup') },
      })
      openDatabases.push(harness.database)
      harness.commands.subscribe(() => { fired.push('listener') })

      const hashBefore = canonicalStateHash(harness.database)

      expect(() => harness.uow.runInTransaction(() => {
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'nested-rb-step-1',
          input: { step: 1 },
          operation: 'clinical-document.save-draft',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-nested-rb-1',
            name: [{ text: '待回滚患者' }],
            resourceType: 'Patient',
          })
          tx.enqueue({ dedupKey: 'rb-outbox-1', kind: 'rb.event', payload: { ok: true } })
          tx.onCommit(() => { fired.push('onCommit:step1') })
          return {
            data: { ok: true as const },
            effects: [{ kind: 'created', reference: 'Patient/patient-nested-rb-1', versionId: '1' }],
          }
        })

        // 第二个嵌套命令抛出异常 -> 仅回滚自身保存点，不写独立失败尝试，外层整体回滚
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'nested-rb-step-2',
          input: { step: 2 },
          operation: 'clinical-document.sign',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-nested-rb-2',
            name: [{ text: '步骤二失败' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { fired.push('onCommit:step2') })
          throw new Error('nested step 2 boom')
        })
      })).toThrow('nested step 2 boom')

      expect(harness.database.driver.inTransaction).toBe(false)
      expect(fired).toEqual([])
      expect(tableCount(harness.database, 'command_receipt')).toBe(0)
      expect(tableCount(harness.database, 'audit_log')).toBe(0)
      expect(tableCount(harness.database, 'action_trace')).toBe(0)
      expect(tableCount(harness.database, 'outbox_event')).toBe(0)
      expect(canonicalStateHash(harness.database)).toBe(hashBefore)
    })

    it('rolls back only the failed nested savepoint when caught by outer transaction and records zero standalone failed attempt rows', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-nested-catch-'))
      temporaryDirectories.push(directory)
      const fired: string[] = []
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)
      harness.commands.subscribe((_ctx, effects) => {
        fired.push(`listener:${effects.map(item => item.reference).join(',')}`)
      })

      harness.commands.runInTransaction(() => {
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ step: z.number() }),
          expectedVersions: {},
          idempotencyKey: 'nested-catch-step-1',
          input: { step: 1 },
          operation: 'clinical-document.save-draft',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-catch-1',
            name: [{ text: '保留步骤一' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { fired.push('onCommit:1') })
          return {
            data: { step: 1 },
            effects: [{ kind: 'created', reference: 'Patient/patient-catch-1', versionId: '1' }],
          }
        })

        expect(() => harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ step: z.number() }),
          expectedVersions: {},
          idempotencyKey: 'nested-catch-step-2',
          input: { step: 2 },
          operation: 'encounter.confirm-diagnosis',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-catch-2',
            name: [{ text: '被吞回滚步骤二' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { fired.push('onCommit:2') })
          throw new Error('recoverable nested failure')
        })).toThrow('recoverable nested failure')

        // 步骤二失败后，步骤三仍可在干净保存点上继续执行并保持审计链连续
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ step: z.number() }),
          expectedVersions: {},
          idempotencyKey: 'nested-catch-step-3',
          input: { step: 3 },
          operation: 'encounter.issue-prescription',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-catch-3',
            name: [{ text: '继续步骤三' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { fired.push('onCommit:3') })
          return {
            data: { step: 3 },
            effects: [{ kind: 'created', reference: 'Patient/patient-catch-3', versionId: '1' }],
          }
        })
      })

      expect(fired).toEqual([
        'onCommit:1',
        'onCommit:3',
        'listener:Patient/patient-catch-1',
        'listener:Patient/patient-catch-3',
      ])
      expect(harness.fhir.read(harness.scope, 'Patient', 'patient-catch-1').id).toBe('patient-catch-1')
      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-catch-2')).toThrow()
      expect(harness.fhir.read(harness.scope, 'Patient', 'patient-catch-3').id).toBe('patient-catch-3')

      const audits = new AuditQuery(harness.database).list(harness.scope)
      expect(audits).toHaveLength(2)
      expect(audits.map(item => [item.sequence, item.operation, item.outcome])).toEqual([
        [1, 'clinical-document.save-draft', 'success'],
        [2, 'encounter.issue-prescription', 'success'],
      ])
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({
        count: 2,
        ok: true,
      })
    })

    it('supports explicit outerTransaction sink and rejects unmanaged raw SQLite transactions while keeping in-transaction hook reentry forbidden', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-nested-explicit-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)

      // 1. 未托管的裸 BEGIN IMMEDIATE（且未传入 outerTransaction）必须 fail-closed 拒绝
      harness.database.driver.exec('BEGIN IMMEDIATE')
      try {
        expect(() => harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'unmanaged-tx-1',
          input: {},
          operation: 'clinical-document.save-draft',
        }, () => ({ data: { ok: true as const }, effects: [] }))).toThrowError(UnmanagedCommandTransactionError)
      } finally {
        harness.database.driver.exec('ROLLBACK')
      }

      // 2. 传入显式 outerTransaction 收集器时，回调与监听器暂存给外层统一触发
      const deferredCallbacks: Array<() => void> = []
      const deferredListeners: Array<{ context: ActorContext; effects: CommandEffect[] }> = []
      let outboxMarked = false
      const outerSink: OuterTransactionPostCommitSink = {
        deferListenerNotification: (context, effects) => { deferredListeners.push({ context, effects }) },
        deferOnCommit: (callback) => { deferredCallbacks.push(callback) },
        markOutboxEnqueued: () => { outboxMarked = true },
      }
      let callbackInvoked = false
      let directListenerCalled = false
      harness.commands.subscribe(() => { directListenerCalled = true })

      harness.database.driver.exec('BEGIN IMMEDIATE')
      try {
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'explicit-outer-1',
          input: {},
          operation: 'clinical-document.save-draft',
          outerTransaction: outerSink,
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'p-explicit',
            name: [{ text: '显式外层事务患者' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { callbackInvoked = true })
          tx.enqueue({ dedupKey: 'explicit-outbox-1', kind: 'explicit.test', payload: { ok: true } })
          return {
            data: { ok: true as const },
            effects: [{ kind: 'created', reference: 'Patient/p-explicit', versionId: '1' }],
          }
        })
        expect(callbackInvoked).toBe(false)
        expect(directListenerCalled).toBe(false)
        expect(deferredCallbacks).toHaveLength(1)
        expect(deferredListeners).toHaveLength(1)
        expect(outboxMarked).toBe(true)
        harness.database.driver.exec('COMMIT')
      } catch (error) {
        if (harness.database.driver.inTransaction) harness.database.driver.exec('ROLLBACK')
        throw error
      }
      deferredCallbacks.forEach(fn => fn())
      expect(callbackInvoked).toBe(true)

      // 3. 同事务钩子内仍严格禁止重入 CommandExecutor
      const HOOK = createInTransactionHookToken<{ readonly x: number }>('outpatient.w3-1-reentry-guard', {
        publisherModuleId: 'outpatient',
      })
      harness.inTransactionHooks.declareModules([
        { id: 'outpatient', layer: 2, publishesHooks: [HOOK] },
        { id: 'cds', layer: 2, subscribesHooks: [HOOK] },
      ])
      harness.inTransactionHooks.register(HOOK, {
        subscriberModuleId: 'cds',
        handler: () => {
          harness.commands.execute({
            context: harness.actor,
            dataSchema: z.object({ ok: z.literal(true) }),
            expectedVersions: {},
            idempotencyKey: 'hook-reentry-1',
            input: {},
            operation: 'clinical-document.save-draft',
          }, () => ({ data: { ok: true as const }, effects: [] }))
        },
      })
      expect(() => harness.commands.execute({
        context: harness.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'hook-outer-1',
        input: {},
        operation: 'clinical-document.save-draft',
      }, (tx) => {
        tx.publishHook(HOOK, { x: 1 })
        return { data: { ok: true as const }, effects: [] }
      })).toThrowError(InTransactionHookError)
    })

    it('records exactly one unified failed attempt when a nested execute fails and aborts an outer execute', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-nested-in-execute-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)

      const fired: string[] = []
      harness.commands.subscribe(() => { fired.push('listener') })

      expect(() => harness.commands.execute({
        context: harness.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'outer-exec-1',
        input: {},
        operation: 'clinical-document.sign',
      }, (outerTx) => {
        outerTx.onCommit(() => { fired.push('outer:onCommit') })
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'inner-exec-ok',
          input: {},
          operation: 'clinical-document.save-draft',
        }, (innerTx) => {
          innerTx.fhir.create(harness.scope, {
            id: 'patient-inner-ok',
            name: [{ text: '内层成功待随外层回滚' }],
            resourceType: 'Patient',
          })
          innerTx.onCommit(() => { fired.push('inner:onCommit') })
          return {
            data: { ok: true as const },
            effects: [{ kind: 'created', reference: 'Patient/patient-inner-ok', versionId: '1' }],
          }
        })
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'inner-exec-fail',
          input: {},
          operation: 'clinical-document.preview-sign',
        }, () => {
          throw new Error('inner preview failed')
        })
        return { data: { ok: true as const }, effects: [] }
      })).toThrow('inner preview failed')

      expect(fired).toEqual([])
      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-inner-ok')).toThrow()
      expect(tableCount(harness.database, 'command_receipt')).toBe(0)
      // 仅最外层命令记录 1 条统一失败尝试（嵌套失败不单独记录）
      const audits = new AuditQuery(harness.database).list(harness.scope)
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        operation: 'clinical-document.sign',
        outcome: 'failed',
        sequence: 1,
      })
      expect(tableCount(harness.database, 'action_trace')).toBe(1)
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({ count: 1, ok: true })
    })
  })

  describe('2. Silent execution mode for pre-signoff preview', () => {
    it('executes multi-step previewable commands inside runSilentPreview with zero DB writes, collected-only callbacks, and silent listeners/outbox/clock', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-silent-multi-'))
      temporaryDirectories.push(directory)
      let outboxWakes = 0
      let listenerCalls = 0
      let callbackCalls = 0
      let clockTicks = 0
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
        onOutboxWakeup: () => { outboxWakes += 1 },
      })
      openDatabases.push(harness.database)
      harness.commands.subscribe(() => { listenerCalls += 1 })
      harness.businessClock.onTick(() => { clockTicks += 1 })

      const hashBefore = canonicalStateHash(harness.database)
      const headBefore = harness.database.driver.prepare(
        'SELECT sequence, hash FROM audit_head WHERE workspace_id = ? AND epoch = ?',
      ).get(harness.scope.workspaceId, harness.scope.epoch)

      const preview = harness.uow.runSilentPreview(() => {
        // 步骤 1：病历草稿（使用 commandOperation 别名）
        const step1 = harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ documentId: z.string(), version: z.string() }),
          expectedVersions: {},
          idempotencyKey: 'preview-step-1',
          input: { text: '主诉发热 2 天' },
          operation: 'clinical-document.save-draft',
        }, (tx) => {
          const patient = tx.fhir.create(harness.scope, {
            id: 'patient-preview-1',
            name: [{ text: '预演患者' }],
            resourceType: 'Patient',
          })
          tx.enqueue({ dedupKey: 'preview-outbox-1', kind: 'preview.event', payload: { id: patient.id } })
          tx.onCommit(() => { callbackCalls += 1 })
          harness.businessClock.advanceTo(harness.scope, '2026-12-09T09:05:00+08:00')
          return {
            data: { documentId: patient.id, version: patient.meta?.versionId ?? '1' },
            effects: [{ kind: 'created', reference: `Patient/${patient.id}`, versionId: '1' }],
          }
        })

        // 即使在预演事务内，也不写入 command_receipt / audit_log / action_trace / outbox_event
        expect(tableCount(harness.database, 'command_receipt')).toBe(0)
        expect(tableCount(harness.database, 'audit_log')).toBe(0)
        expect(tableCount(harness.database, 'action_trace')).toBe(0)
        expect(tableCount(harness.database, 'outbox_event')).toBe(0)

        // 步骤 2：签署（使用 catalog id），可见步骤 1 在同一事务中未提交的业务写入与版本
        const step2 = harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ signedVersion: z.string() }),
          expectedVersions: { 'Patient/patient-preview-1': step1.data.version },
          idempotencyKey: 'preview-step-2',
          input: { confirm: true },
          operation: 'encounter.clinical-document.sign',
        }, (tx) => {
          const existing = tx.fhir.read(harness.scope, 'Patient', 'patient-preview-1')
          const updated = tx.fhir.update(harness.scope, {
            ...existing,
            name: [{ text: '预演患者（已签）' }],
          }, '1')
          tx.onCommit(() => { callbackCalls += 1 })
          return {
            data: { signedVersion: updated.meta?.versionId ?? '2' },
            effects: [{ kind: 'updated', reference: 'Patient/patient-preview-1', versionId: '2' }],
          }
        })

        // 步骤 3：若某组在预演中失败，其保存点回滚且收集回调被丢弃，不写失败尝试
        expect(() => harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.boolean() }),
          expectedVersions: {},
          idempotencyKey: 'preview-step-3-fail',
          input: {},
          operation: 'encounter.issue-prescription',
        }, (tx) => {
          tx.onCommit(() => { callbackCalls += 1 })
          throw new Error('ALLERGY_CONFLICT')
        })).toThrow('ALLERGY_CONFLICT')

        return { step1, step2 }
      })

      expect(harness.database.driver.inTransaction).toBe(false)
      expect(preview.result.step1.data.documentId).toBe('patient-preview-1')
      expect(preview.result.step2.data.signedVersion).toBe('2')
      // 仅收集成功释放的 2 个步骤的提交后回调，且全部未执行
      expect(preview.collectedOnCommitCallbacks).toHaveLength(2)
      expect(callbackCalls).toBe(0)
      expect(listenerCalls).toBe(0)
      expect(outboxWakes).toBe(0)
      expect(clockTicks).toBe(0)

      // 持久库零改动：业务记录、FHIR、回执、审计、audit_head、操作轨迹、Outbox 全部不变
      expect(tableCount(harness.database, 'command_receipt')).toBe(0)
      expect(tableCount(harness.database, 'audit_log')).toBe(0)
      expect(tableCount(harness.database, 'action_trace')).toBe(0)
      expect(tableCount(harness.database, 'outbox_event')).toBe(0)
      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-preview-1')).toThrow()
      expect(harness.database.driver.prepare(
        'SELECT sequence, hash FROM audit_head WHERE workspace_id = ? AND epoch = ?',
      ).get(harness.scope.workspaceId, harness.scope.epoch)).toEqual(headBefore)
      expect(canonicalStateHash(harness.database)).toBe(hashBefore)
    })

    it('rejects non-previewable and cache-mutating operations fail-closed before authorize or handler runs, and supports standalone executeSilent', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-silent-gate-'))
      temporaryDirectories.push(directory)
      let outboxWakes = 0
      let listenerCalls = 0
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
        onOutboxWakeup: () => { outboxWakes += 1 },
      })
      openDatabases.push(harness.database)
      harness.commands.subscribe(() => { listenerCalls += 1 })

      const hashBefore = canonicalStateHash(harness.database)
      const cacheState = { version: 1 }
      let authorizeCalls = 0
      let handlerCalls = 0

      for (const forbiddenOperation of [
        'patient.create',
        'patient.create-synthetic',
        'inpatient.surgery.request',
        'inpatient.surgery.record-material',
        'admin.deployment-policy.update',
        'admin.laboratory-services.publish',
        'admin.disease-packs.disable',
      'admin.disease-packs.enable',
        'catalog.concept-mappings.approve',
        'unknown.custom.operation',
      ]) {
        expect(() => harness.commands.execute({
          authorize: () => { authorizeCalls += 1 },
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: `forbid-${forbiddenOperation}`,
          input: {},
          operation: forbiddenOperation,
          silent: true,
        }, () => {
          handlerCalls += 1
          cacheState.version += 1
          return { data: { ok: true as const }, effects: [] }
        })).toThrowError(CommandNotPreviewableError)

        // 在 runSilentPreview 内同样 fail-closed 拦截
        expect(() => harness.commands.runSilentPreview(() => {
          harness.commands.execute({
            authorize: () => { authorizeCalls += 1 },
            context: harness.actor,
            dataSchema: z.object({ ok: z.literal(true) }),
            expectedVersions: {},
            idempotencyKey: `forbid-scoped-${forbiddenOperation}`,
            input: {},
            operation: forbiddenOperation,
          }, () => {
            handlerCalls += 1
            cacheState.version += 1
            return { data: { ok: true as const }, effects: [] }
          })
        })).toThrowError(CommandNotPreviewableError)
      }

      expect(authorizeCalls).toBe(0)
      expect(handlerCalls).toBe(0)
      expect(cacheState.version).toBe(1)

      // 独立 executeSilent 执行可预演操作后无条件回滚并收集回调不执行
      let silentCallbackInvoked = false
      const singleSilent = harness.commands.executeSilent({
        context: harness.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'single-silent-1',
        input: { draft: true },
        operation: 'inpatient.order.issue',
      }, (tx) => {
        tx.fhir.create(harness.scope, {
          id: 'patient-single-silent',
          name: [{ text: '单次静默预演' }],
          resourceType: 'Patient',
        })
        tx.enqueue({ dedupKey: 'single-silent-outbox', kind: 'order.issued', payload: {} })
        tx.onCommit(() => { silentCallbackInvoked = true })
        return {
          data: { ok: true as const },
          effects: [{ kind: 'created', reference: 'Patient/patient-single-silent', versionId: '1' }],
        }
      })

      expect(singleSilent.response.data.ok).toBe(true)
      expect(singleSilent.collectedOnCommitCallbacks).toHaveLength(1)
      expect(silentCallbackInvoked).toBe(false)
      expect(listenerCalls).toBe(0)
      expect(outboxWakes).toBe(0)
      expect(canonicalStateHash(harness.database)).toBe(hashBefore)

      // 静默预演作用域内显式传 silent: false 必须 fail-closed 拒绝
      expect(() => harness.commands.runSilentPreview(() => {
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'silent-override-attempt',
          input: {},
          operation: 'inpatient.order.issue',
          silent: false,
        }, () => ({ data: { ok: true as const }, effects: [] }))
      })).toThrow(/non-silent command.*silent preview/i)
      expect(canonicalStateHash(harness.database)).toBe(hashBefore)
    })
  })

  describe('3. Optional beforeCommit hook (direct, outer transaction, and async-scoped)', () => {
    it('executes direct invocation.beforeCommit inside the same transaction after writes and rolls back atomically on throw', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-before-commit-direct-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)

      // 1. 成功路径：beforeCommit 可见业务写入与完整 response，并在同一事务中一并落库
      let observedAuditId = ''
      let onCommitRan = false
      const committed = harness.commands.execute({
        beforeCommit: ({ operation, response }) => {
          expect(operation).toBe('encounter.confirm-diagnosis')
          expect(harness.database.driver.inTransaction).toBe(true)
          expect(harness.fhir.read(harness.scope, 'Patient', 'patient-bc-ok').id).toBe('patient-bc-ok')
          observedAuditId = response.auditId
          harness.database.driver.prepare(
            'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
          ).run('fencing:ok', response.auditId)
        },
        context: harness.actor,
        dataSchema: z.object({ patientId: z.string() }),
        expectedVersions: {},
        idempotencyKey: 'bc-ok-1',
        input: { ok: true },
        operation: 'encounter.confirm-diagnosis',
      }, (tx) => {
        const patient = tx.fhir.create(harness.scope, {
          id: 'patient-bc-ok',
          name: [{ text: '提交前钩子成功' }],
          resourceType: 'Patient',
        })
        tx.onCommit(() => { onCommitRan = true })
        return {
          data: { patientId: patient.id },
          effects: [{ kind: 'created', reference: `Patient/${patient.id}`, versionId: '1' }],
        }
      })

      expect(observedAuditId).toBe(committed.auditId)
      expect(onCommitRan).toBe(true)
      expect(harness.database.driver.prepare(
        "SELECT value FROM runtime_metadata WHERE key = 'fencing:ok'",
      ).get()).toEqual({ value: committed.auditId })

      // 2. 失败路径：beforeCommit 抛错 -> 业务写入、回执、钩子写入整事务回滚，onCommit 不触发
      let failedOnCommitRan = false
      let failedListenerCalled = false
      const unsub = harness.commands.subscribe(() => { failedListenerCalled = true })
      expect(() => harness.commands.execute({
        beforeCommit: () => {
          harness.database.driver.prepare(
            'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
          ).run('fencing:must-rollback', 'dirty')
          throw new Error('CHANGESET_FENCING_LOST')
        },
        context: harness.actor,
        dataSchema: z.object({ patientId: z.string() }),
        expectedVersions: {},
        idempotencyKey: 'bc-fail-1',
        input: { ok: false },
        operation: 'encounter.confirm-diagnosis',
      }, (tx) => {
        const patient = tx.fhir.create(harness.scope, {
          id: 'patient-bc-fail',
          name: [{ text: '提交前钩子回滚' }],
          resourceType: 'Patient',
        })
        tx.onCommit(() => { failedOnCommitRan = true })
        return {
          data: { patientId: patient.id },
          effects: [{ kind: 'created', reference: `Patient/${patient.id}`, versionId: '1' }],
        }
      })).toThrow('CHANGESET_FENCING_LOST')
      unsub()

      expect(failedOnCommitRan).toBe(false)
      expect(failedListenerCalled).toBe(false)
      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-bc-fail')).toThrow()
      expect(harness.database.driver.prepare(
        "SELECT value FROM runtime_metadata WHERE key = 'fencing:must-rollback'",
      ).get()).toBeUndefined()
      expect(harness.commands.lookupRecoveryReceipt({
        ...harness.scope,
        actorId: harness.actor.actorId,
        idempotencyKey: 'bc-fail-1',
        operation: 'encounter.confirm-diagnosis',
      })).toEqual({ found: false })
      // 顶层命令失败仍记录失败尝试，且审计链完整
      expect(new AuditQuery(harness.database).list(harness.scope)).toMatchObject([
        { operation: 'encounter.confirm-diagnosis', outcome: 'success', sequence: 1 },
        { operation: 'encounter.confirm-diagnosis', outcome: 'failed', sequence: 2 },
      ])
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({ count: 2, ok: true })
    })

    it('rolls back entire outer transaction when uow/commands beforeCommit throws and supports async-scoped runWithBeforeCommit (one-shot, no replay trigger)', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-before-commit-outer-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)

      // 1. 外层事务 beforeCommit 抛错 -> 整组嵌套命令一起回滚
      const hashBefore = canonicalStateHash(harness.database)
      let deferredFired = false
      expect(() => harness.uow.runInTransaction(() => {
        harness.commands.execute({
          context: harness.actor,
          dataSchema: z.object({ ok: z.literal(true) }),
          expectedVersions: {},
          idempotencyKey: 'outer-bc-step-1',
          input: {},
          operation: 'clinical-document.save-draft',
        }, (tx) => {
          tx.fhir.create(harness.scope, {
            id: 'patient-outer-bc',
            name: [{ text: '外层栅栏回滚' }],
            resourceType: 'Patient',
          })
          tx.onCommit(() => { deferredFired = true })
          return {
            data: { ok: true as const },
            effects: [{ kind: 'created', reference: 'Patient/patient-outer-bc', versionId: '1' }],
          }
        })
      }, {
        beforeCommit: () => {
          throw new Error('CHANGESET_FENCING_LOST')
        },
      })).toThrow('CHANGESET_FENCING_LOST')

      expect(deferredFired).toBe(false)
      expect(canonicalStateHash(harness.database)).toBe(hashBefore)

      // 2. runWithBeforeCommit 支持跨 async 分发同事务标记免审批提议，单次生效且重放时不重复触发
      let scopedHookRuns = 0
      const executeTarget = () => harness.commands.execute({
        context: harness.actor,
        dataSchema: z.object({ tagged: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'auto-proposal-key-1',
        input: { proposalId: 'prop-1' },
        operation: 'encounter.confirm-diagnosis',
      }, (tx) => {
        tx.fhir.create(harness.scope, {
          id: 'patient-auto-prop-1',
          name: [{ text: '免审批同事务标记' }],
          resourceType: 'Patient',
        })
        return {
          data: { tagged: true as const },
          effects: [{ kind: 'created', reference: 'Patient/patient-auto-prop-1', versionId: '1' }],
        }
      })

      await harness.commands.runWithBeforeCommit(
        ({ response }) => {
          scopedHookRuns += 1
          harness.database.driver.prepare(
            'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
          ).run('proposal:prop-1', response.auditId)
        },
        async () => {
          await Promise.resolve()
          executeTarget()
          // 同作用域后续命令不重复触发单次钩子
          harness.commands.execute({
            context: harness.actor,
            dataSchema: z.object({ ok: z.literal(true) }),
            expectedVersions: {},
            idempotencyKey: 'auto-proposal-follow-up',
            input: {},
            operation: 'clinical-document.save-draft',
          }, () => ({ data: { ok: true as const }, effects: [] }))
        },
        { operation: 'encounter.confirm-diagnosis' },
      )

      expect(scopedHookRuns).toBe(1)
      expect(harness.database.driver.prepare(
        "SELECT value FROM runtime_metadata WHERE key = 'proposal:prop-1'",
      ).get()).toBeDefined()

      // 幂等重放不触发 beforeCommit
      await harness.commands.runWithBeforeCommit(
        () => { scopedHookRuns += 1 },
        async () => {
          executeTarget()
        },
        { operation: 'encounter.confirm-diagnosis' },
      )
      expect(scopedHookRuns).toBe(1)

      // 若 runWithBeforeCommit 钩子抛错，目标命令整事务回滚
      await expect(harness.commands.runWithBeforeCommit(
        () => { throw new Error('PROPOSAL_EXPIRED_RACE') },
        async () => {
          await Promise.resolve()
          harness.commands.execute({
            context: harness.actor,
            dataSchema: z.object({ ok: z.literal(true) }),
            expectedVersions: {},
            idempotencyKey: 'auto-proposal-fail-1',
            input: {},
            operation: 'encounter.confirm-diagnosis',
          }, (tx) => {
            tx.fhir.create(harness.scope, {
              id: 'patient-auto-prop-fail',
              name: [{ text: '提议已过期回滚' }],
              resourceType: 'Patient',
            })
            return {
              data: { ok: true as const },
              effects: [{ kind: 'created', reference: 'Patient/patient-auto-prop-fail', versionId: '1' }],
            }
          })
        },
        { operation: 'encounter.confirm-diagnosis' },
      )).rejects.toThrow('PROPOSAL_EXPIRED_RACE')

      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-auto-prop-fail')).toThrow()

      // beforeCommit 返回 Promise/thenable 时 fail-closed 拒绝并整事务回滚
      const asyncBeforeCommit = (() => Promise.resolve()) as unknown as () => void
      expect(() => harness.commands.execute({
        beforeCommit: asyncBeforeCommit,
        context: harness.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'bc-async-reject-1',
        input: {},
        operation: 'encounter.confirm-diagnosis',
      }, (tx) => {
        tx.fhir.create(harness.scope, {
          id: 'patient-async-bc-reject',
          name: [{ text: '异步钩子回滚' }],
          resourceType: 'Patient',
        })
        return {
          data: { ok: true as const },
          effects: [{ kind: 'created', reference: 'Patient/patient-async-bc-reject', versionId: '1' }],
        }
      })).toThrow(/beforeCommit hook must be synchronous/i)
      expect(() => harness.fhir.read(harness.scope, 'Patient', 'patient-async-bc-reject')).toThrow()
    })
  })

  describe('4. Non-throwing recovery receipt query (role-independent)', () => {
    it('returns { found: false } without throwing 404 when missing or incomplete, and finds completed receipts across practitionerRoleId changes', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-recovery-lookup-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
      })
      openDatabases.push(harness.database)

      // 缺失时返回 { found: false }，不抛 404
      expect(harness.commands.lookupRecoveryReceipt({
        ...harness.scope,
        actorId: harness.actor.actorId,
        idempotencyKey: 'missing-recovery-key',
        operation: 'encounter.confirm-diagnosis',
      })).toEqual({ found: false })

      // 以岗位 role-outpatient-a 且携带委托信息执行命令
      const delegatedActor: ActorContext = {
        ...harness.actor,
        actorId: 'actor-clinician-assistant',
        actorKind: 'agent',
        delegatedSessionId: 'delegated-sess-001',
        delegatingActorId: 'actor-doctor-w3',
        practitionerRoleId: 'role-outpatient-a',
      }
      const executed = harness.commands.execute({
        context: delegatedActor,
        dataSchema: z.object({ confirmed: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'recovery-key-001',
        input: { diagnosis: 'J06.9' },
        operation: 'encounter.confirm-diagnosis',
      }, () => ({
        data: { confirmed: true as const },
        effects: [],
      }))

      // 即使调用方当前执业岗位已切换，readReceipt 按岗位绑定会 404，但 lookupRecoveryReceipt 不绑定岗位且直接命中
      expect(() => harness.commands.readReceipt(
        { ...delegatedActor, practitionerRoleId: 'role-outpatient-b' },
        'encounter.confirm-diagnosis',
        'recovery-key-001',
      )).toThrow(/not found/i)

      const recovered = harness.commands.lookupRecoveryReceipt({
        ...harness.scope,
        actorId: 'actor-clinician-assistant',
        idempotencyKey: 'recovery-key-001',
        operation: 'encounter.confirm-diagnosis',
      })
      expect(recovered).toEqual({
        found: true,
        receipt: expect.objectContaining({
          actorId: 'actor-clinician-assistant',
          auditId: executed.auditId,
          delegatedSessionId: 'delegated-sess-001',
          delegatingActorId: 'actor-doctor-w3',
          epoch: harness.scope.epoch,
          idempotencyKey: 'recovery-key-001',
          operation: 'encounter.confirm-diagnosis',
          practitionerRoleId: 'role-outpatient-a',
          requestId: executed.requestId,
          response: executed,
          status: 'completed',
          workspaceId: harness.scope.workspaceId,
        }),
      })

      // 未完成状态（executing）在恢复查询中视为不存在
      harness.database.driver.prepare(`
        INSERT INTO command_receipt (
          workspace_id, epoch, actor_id, practitioner_role_id, operation, idempotency_key,
          request_hash, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'executing', ?, ?)
      `).run(
        harness.scope.workspaceId,
        harness.scope.epoch,
        harness.actor.actorId,
        harness.actor.practitionerRoleId,
        'encounter.confirm-diagnosis',
        'still-executing-key',
        'f'.repeat(64),
        '2026-12-09T06:00:00.000Z',
        '2026-12-09T06:00:00.000Z',
      )
      expect(harness.commands.lookupRecoveryReceipt({
        ...harness.scope,
        actorId: harness.actor.actorId,
        idempotencyKey: 'still-executing-key',
        operation: 'encounter.confirm-diagnosis',
      })).toEqual({ found: false })
    })
  })

  describe('5. Delegation session trace columns, backward-compatible audit hash chain, and 3-path migration determinism', () => {
    it('persists delegation trace columns, keeps non-delegated hashes identical to legacy formula, and detects tampering on delegated rows', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-delegation-audit-'))
      temporaryDirectories.push(directory)
      const fixedNow = '2026-12-09T06:30:00.000Z'
      const harness = createKernelHarness({
        databasePath: join(directory, 'clinmesh.sqlite'),
        now: () => new Date(fixedNow),
      })
      openDatabases.push(harness.database)

      // 1. 无委托信息的命令：哈希必须与旧版（不含委托键）严格逐字节一致
      const humanResult = harness.commands.execute({
        context: harness.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'human-no-delegation-1',
        input: { step: 'human' },
        operation: 'clinical-document.save-draft',
      }, () => ({ data: { ok: true as const }, effects: [] }))

      const humanAuditRow = z.object({
        audit_id: z.string(),
        current_hash: z.string(),
        delegated_session_id: z.string().nullable(),
        delegating_actor_id: z.string().nullable(),
        previous_hash: z.string(),
        request_hash: z.string(),
      }).parse(harness.database.driver.prepare(
        'SELECT audit_id, previous_hash, current_hash, request_hash, delegating_actor_id, delegated_session_id FROM audit_log WHERE sequence = 1',
      ).get())

      const legacyFormulaHash = canonicalJsonHash({
        actorId: harness.actor.actorId,
        auditId: humanResult.auditId,
        operation: 'clinical-document.save-draft',
        practitionerId: harness.actor.practitionerId,
        practitionerRoleId: harness.actor.practitionerRoleId,
        previousHash: '0'.repeat(64),
        requestHash: humanAuditRow.request_hash,
        roleCode: harness.actor.roleCode,
        sequence: 1,
        timestamp: fixedNow,
      })
      expect(humanAuditRow.delegating_actor_id).toBeNull()
      expect(humanAuditRow.delegated_session_id).toBeNull()
      expect(humanAuditRow.current_hash).toBe(legacyFormulaHash)

      // 2. 携带委托会话信息的命令：写入 command_receipt 与 audit_log，且将两列纳入审计哈希链
      const delegatedActor: ActorContext = {
        ...harness.actor,
        actorId: 'actor-clinician-assistant',
        actorKind: 'agent',
        delegatedSessionId: 'session-delegated-99',
        delegatingActorId: 'actor-doctor-w3',
      }
      const delegatedResult = harness.commands.execute({
        context: delegatedActor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: 'delegated-write-1',
        input: { step: 'delegated' },
        operation: 'clinical-document.save-draft',
      }, () => ({ data: { ok: true as const }, effects: [] }))

      expect(harness.commands.readReceipt(delegatedActor, 'clinical-document.save-draft', 'delegated-write-1')).toEqual({
        delegatedSessionId: 'session-delegated-99',
        delegatingActorId: 'actor-doctor-w3',
        idempotencyKey: 'delegated-write-1',
        operationId: 'clinical-document.save-draft',
        response: delegatedResult,
        status: 'completed',
      })

      const delegatedAuditRow = z.object({
        current_hash: z.string(),
        delegated_session_id: z.string().nullable(),
        delegating_actor_id: z.string().nullable(),
        previous_hash: z.string(),
        request_hash: z.string(),
      }).parse(harness.database.driver.prepare(
        'SELECT previous_hash, current_hash, request_hash, delegating_actor_id, delegated_session_id FROM audit_log WHERE sequence = 2',
      ).get())

      expect(delegatedAuditRow.delegating_actor_id).toBe('actor-doctor-w3')
      expect(delegatedAuditRow.delegated_session_id).toBe('session-delegated-99')

      const hashWithoutDelegation = computeAuditEntryHash({
        actorId: delegatedActor.actorId,
        auditId: delegatedResult.auditId,
        operation: 'clinical-document.save-draft',
        practitionerId: delegatedActor.practitionerId,
        practitionerRoleId: delegatedActor.practitionerRoleId,
        previousHash: humanAuditRow.current_hash,
        requestHash: delegatedAuditRow.request_hash,
        roleCode: delegatedActor.roleCode,
        sequence: 2,
        timestamp: fixedNow,
      })
      expect(delegatedAuditRow.current_hash).not.toBe(hashWithoutDelegation)

      // AuditQuery.list 返回委托两列，且 verifyChain 全链校验通过
      expect(new AuditQuery(harness.database).list(harness.scope)).toMatchObject([
        { actorId: harness.actor.actorId, sequence: 1 },
        {
          actorId: 'actor-clinician-assistant',
          delegatedSessionId: 'session-delegated-99',
          delegatingActorId: 'actor-doctor-w3',
          sequence: 2,
        },
      ])
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toEqual({
        count: 2,
        headHash: delegatedAuditRow.current_hash,
        ok: true,
      })

      // 篡改任一委托列（改值或置空）都会破坏审计链校验
      harness.database.driver.prepare(
        "UPDATE audit_log SET delegated_session_id = 'session-tampered' WHERE sequence = 2",
      ).run()
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({
        ok: false,
        sequence: 2,
      })
      harness.database.driver.prepare(
        "UPDATE audit_log SET delegated_session_id = 'session-delegated-99', delegating_actor_id = NULL WHERE sequence = 2",
      ).run()
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({
        ok: false,
        sequence: 2,
      })
    })

    it('upgrades pre-0145 databases with deterministic canonicalStateHash and intact legacy audit chain across fresh, upgrade, and backup/restore paths', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-migration-0145-'))
      temporaryDirectories.push(directory)
      const migrationFile = '0145_command-delegation-columns.sql'
      const scope = { epoch: 'epoch-0145', workspaceId: 'workspace-0145' } as const
      const fixedTimestamp = '2026-12-09T06:45:00.000Z'
      const requestHash = 'd'.repeat(64)
      const historicalAuditHash = canonicalJsonHash({
        actorId: 'actor-legacy-doctor',
        auditId: 'audit-pre-0145-1',
        operation: 'clinical-document.save-draft',
        practitionerId: 'practitioner-legacy',
        practitionerRoleId: 'role-legacy-doctor',
        previousHash: '0'.repeat(64),
        requestHash,
        roleCode: 'outpatient-doctor',
        sequence: 1,
        timestamp: fixedTimestamp,
      })

      const seedLegacyFacts = (database: ClinMeshDatabase) => {
        database.driver.prepare(
          "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000145' WHERE singleton = 1",
        ).run()
        database.driver.prepare(`
          INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
          VALUES (?, '0145 委托列迁移验证', ?, ?)
        `).run(scope.workspaceId, scope.epoch, fixedTimestamp)
        database.driver.prepare(`
          INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
          VALUES (?, ?, 'active', 'w3-1-0145-contract', ?, ?)
        `).run(scope.workspaceId, scope.epoch, fixedTimestamp, fixedTimestamp)
        database.driver.prepare(`
          INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
          VALUES (?, ?, 'run-0145', 'w3-1-0145-contract', 'active', ?)
        `).run(scope.workspaceId, scope.epoch, fixedTimestamp)
        database.driver.prepare(`
          INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
          VALUES (?, 'actor-clinician-assistant', 'agent', 'active', ?)
          ON CONFLICT (workspace_id, actor_id) DO NOTHING
        `).run(scope.workspaceId, fixedTimestamp)
        database.driver.prepare(`
          INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
          VALUES (?, ?, 1, ?)
        `).run(scope.workspaceId, scope.epoch, historicalAuditHash)
        database.driver.prepare(`
          INSERT INTO audit_log (
            workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
            real_timestamp, actor_id, practitioner_id, practitioner_role_id,
            role_code, scenario_run_id, operation, outcome, request_hash, agent_grant_id
          ) VALUES (?, ?, 'audit-pre-0145-1', 1, ?, ?, ?, 'actor-legacy-doctor',
            'practitioner-legacy', 'role-legacy-doctor',
            'outpatient-doctor', 'run-0145', 'clinical-document.save-draft', 'success', ?, NULL)
        `).run(scope.workspaceId, scope.epoch, '0'.repeat(64), historicalAuditHash, fixedTimestamp, requestHash)
        database.driver.prepare(`
          INSERT INTO command_receipt (
            workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id, operation, idempotency_key,
            request_hash, status, response_json, created_at, updated_at
          ) VALUES (?, ?, 'actor-legacy-doctor', 'role-legacy-doctor', NULL,
            'clinical-document.save-draft', 'legacy-0145-key-1', ?, 'completed',
            '{"auditId":"audit-pre-0145-1","data":{"ok":true},"effects":[],"requestId":"req-legacy-1","warnings":[]}',
            ?, ?)
        `).run(scope.workspaceId, scope.epoch, requestHash, fixedTimestamp, fixedTimestamp)
      }

      const appendPostUpgradeDelegatedRow = (database: ClinMeshDatabase) => {
        const delegatedHash = computeAuditEntryHash({
          actorId: 'actor-clinician-assistant',
          auditId: 'audit-post-0145-2',
          delegatedSessionId: 'sess-post-0145',
          delegatingActorId: 'actor-legacy-doctor',
          operation: 'clinical-document.save-draft',
          practitionerId: 'practitioner-legacy',
          practitionerRoleId: 'role-legacy-doctor',
          previousHash: historicalAuditHash,
          requestHash,
          roleCode: 'outpatient-doctor',
          sequence: 2,
          timestamp: fixedTimestamp,
        })
        database.driver.prepare(`
          INSERT INTO audit_log (
            workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
            real_timestamp, actor_id, practitioner_id, practitioner_role_id,
            role_code, scenario_run_id, operation, outcome, request_hash, agent_grant_id,
            delegating_actor_id, delegated_session_id
          ) VALUES (?, ?, 'audit-post-0145-2', 2, ?, ?, ?, 'actor-clinician-assistant',
            'practitioner-legacy', 'role-legacy-doctor',
            'outpatient-doctor', 'run-0145', 'clinical-document.save-draft', 'success', ?, NULL,
            'actor-legacy-doctor', 'sess-post-0145')
        `).run(scope.workspaceId, scope.epoch, historicalAuditHash, delegatedHash, fixedTimestamp, requestHash)
        database.driver.prepare(
          'UPDATE audit_head SET sequence = 2, hash = ? WHERE workspace_id = ? AND epoch = ?',
        ).run(delegatedHash, scope.workspaceId, scope.epoch)
        database.driver.prepare(`
          INSERT INTO command_receipt (
            workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id,
            delegating_actor_id, delegated_session_id, operation, idempotency_key,
            request_hash, status, response_json, created_at, updated_at
          ) VALUES (?, ?, 'actor-clinician-assistant', 'role-legacy-doctor', NULL,
            'actor-legacy-doctor', 'sess-post-0145', 'clinical-document.save-draft', 'post-0145-key-2',
            ?, 'completed',
            '{"auditId":"audit-post-0145-2","data":{"ok":true},"effects":[],"requestId":"req-post-2","warnings":[]}',
            ?, ?)
        `).run(scope.workspaceId, scope.epoch, requestHash, fixedTimestamp, fixedTimestamp)
      }

      const drizzleDir = fileURLToPath(new URL('../drizzle', import.meta.url))
      const preMigrationDirectory = join(directory, 'pre-0145-migrations')
      await mkdir(preMigrationDirectory)
      const preMigrations = (await readdir(drizzleDir))
        .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migrationFile)
        .toSorted()
      await Promise.all(preMigrations.map(file => copyFile(
        join(drizzleDir, file),
        join(preMigrationDirectory, file),
      )))

      const freshPath = join(directory, 'fresh.sqlite')
      const legacyPath = join(directory, 'legacy.sqlite')
      const backupPath = join(directory, 'backup.sqlite')
      const restoredPath = join(directory, 'restored.sqlite')

      // Path 1: 全新建库
      const freshDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: freshPath })
      openDatabases.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      for (const table of ['command_receipt', 'audit_log'] as const) {
        expect(tableColumnSchema.parse(freshDb.driver.pragma(`table_info(${table})`))).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'delegating_actor_id', notnull: 0 }),
            expect.objectContaining({ name: 'delegated_session_id', notnull: 0 }),
          ]),
        )
      }
      seedLegacyFacts(freshDb)
      seedPatientChannelPrincipals(freshDb)
      appendPostUpgradeDelegatedRow(freshDb)
      expect(new AuditQuery(freshDb).verifyChain(scope)).toMatchObject({ count: 2, ok: true })
      const freshHash = canonicalStateHash(freshDb)
      freshDb.close()

      // Path 2: pre-0145 旧库升级
      const legacyDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: legacyPath })
      openDatabases.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      seedLegacyFacts(legacyDb)
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [migrationFile, '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      // 升级后历史记录两列为 NULL 且旧哈希链校验通过
      expect(new AuditQuery(legacyDb).verifyChain(scope)).toEqual({
        count: 1,
        headHash: historicalAuditHash,
        ok: true,
      })
      appendPostUpgradeDelegatedRow(legacyDb)
      expect(new AuditQuery(legacyDb).verifyChain(scope)).toMatchObject({ count: 2, ok: true })
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Path 3: 备份与恢复
      expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
        canonicalStateHash: upgradedHash,
        integrity: 'ok',
        schemaVersion: expectedSchemaVersion(),
      })
      expect(await restoreDatabase({
        authorityDatabasePath: legacyPath,
        backupPath,
        busyTimeoutMs: 5_000,
        destinationPath: restoredPath,
        expectedSchemaVersion: expectedSchemaVersion(),
      })).toMatchObject({
        canonicalStateHash: upgradedHash,
        integrity: 'ok',
        schemaVersion: expectedSchemaVersion(),
      })
      const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: restoredPath })
      openDatabases.push(restoredDb)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(new AuditQuery(restoredDb).verifyChain(scope)).toMatchObject({ count: 2, ok: true })
      expect(new CommandExecutor(restoredDb, new FhirRepository(restoredDb)).lookupRecoveryReceipt({
        ...scope,
        actorId: 'actor-clinician-assistant',
        idempotencyKey: 'post-0145-key-2',
        operation: 'clinical-document.save-draft',
      })).toMatchObject({
        found: true,
        receipt: {
          delegatedSessionId: 'sess-post-0145',
          delegatingActorId: 'actor-legacy-doctor',
          status: 'completed',
        },
      })
    })

    it('normalizes blank delegation strings to NULL and preserves original post-release error in nested SAVEPOINT', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-1-edge-'))
      temporaryDirectories.push(directory)
      const harness = createKernelHarness({ databasePath: join(directory, 'edge.sqlite') })
      openDatabases.push(harness.database)

      // 1. 空白委托字段归一化为 NULL，确保不破坏 Zod min(1) 读取与审计链校验
      const blankContext: ActorContext = {
        ...harness.actor,
        delegatedSessionId: '   ',
        delegatingActorId: '',
      }
      harness.commands.execute(
        {
          context: blankContext,
          dataSchema: z.object({ ok: z.boolean() }),
          expectedVersions: {},
          idempotencyKey: 'blank-delegation-key',
          input: { ok: true },
          operation: 'clinical-document.save-draft',
        },
        () => ({ data: { ok: true }, effects: [] }),
      )
      const receipt = harness.commands.readReceipt(
        blankContext,
        'clinical-document.save-draft',
        'blank-delegation-key',
      )
      expect(receipt).toMatchObject({ status: 'completed' })
      expect(receipt.delegatedSessionId).toBeUndefined()
      expect(receipt.delegatingActorId).toBeUndefined()
      const recovered = harness.commands.lookupRecoveryReceipt({
        ...harness.scope,
        actorId: blankContext.actorId,
        idempotencyKey: 'blank-delegation-key',
        operation: 'clinical-document.save-draft',
      })
      expect(recovered).toMatchObject({
        found: true,
        receipt: { status: 'completed' },
      })
      if (recovered.found) {
        expect(recovered.receipt.delegatedSessionId).toBeUndefined()
        expect(recovered.receipt.delegatingActorId).toBeUndefined()
      }
      const auditEvents = new AuditQuery(harness.database).list(harness.scope)
      expect(auditEvents).toHaveLength(1)
      expect(auditEvents[0]?.delegatedSessionId).toBeUndefined()
      expect(auditEvents[0]?.delegatingActorId).toBeUndefined()
      expect(harness.database.driver.prepare(
        'SELECT delegating_actor_id, delegated_session_id FROM audit_log WHERE workspace_id = ? AND epoch = ?',
      ).get(harness.scope.workspaceId, harness.scope.epoch)).toEqual({
        delegated_session_id: null,
        delegating_actor_id: null,
      })
      expect(new AuditQuery(harness.database).verifyChain(harness.scope)).toMatchObject({
        count: 1,
        ok: true,
      })

      // 2. 嵌套 SAVEPOINT 释放后 outerSink 抛错时保留原始异常，不触发二次 ROLLBACK TO SAVEPOINT
      harness.database.driver.exec('BEGIN IMMEDIATE')
      try {
        expect(() => harness.commands.execute(
          {
            context: harness.actor,
            dataSchema: z.object({ ok: z.boolean() }),
            expectedVersions: {},
            idempotencyKey: 'post-release-sink-error-key',
            input: { ok: true },
            operation: 'clinical-document.save-draft',
            outerTransaction: {
              deferListenerNotification() {},
              deferOnCommit() {
                throw new Error('outer-sink-post-release-failure')
              },
              markOutboxEnqueued() {},
            },
          },
          (tx) => {
            tx.onCommit(() => {})
            return { data: { ok: true }, effects: [] }
          },
        )).toThrow('outer-sink-post-release-failure')
      } finally {
        if (harness.database.driver.inTransaction) {
          harness.database.driver.exec('ROLLBACK')
        }
      }
    })
  })
})
