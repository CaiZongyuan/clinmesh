import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AuditQuery,
  CommandExecutor,
  CommandTransaction,
  FhirRepository,
  InTransactionHookError,
  InTransactionHookRegistry,
  ModuleHost,
  OutboxRepository,
  SqliteUnitOfWork,
  WorkspaceRepository,
  applyMigrations,
  createInTransactionHookToken,
  getClinMeshModuleCatalogEntry,
  isInTransactionHookExecuting,
  openClinMeshDatabase,
  type ActorContext,
  type ClinMeshDatabase,
  type InTransactionHookContext,
  type InTransactionHookHandler,
  type ModuleDefinition,
} from '../src/kernel/index.ts'
import { WorkflowService } from '../src/composition/workflow-service.ts'
import { BILLING_PORT, type BillingPort } from '../src/modules/billing/ports.ts'
import { CDS_PORT, type CdsPort } from '../src/modules/cds/ports.ts'
import {
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  createDiagnosticsModule,
  diagnosticsModule,
  type DiagnosticsPort,
} from '../src/modules/diagnostics/index.ts'
import { HOSPITAL_CATALOG_PORT, type HospitalCatalogPort } from '../src/modules/hospital-catalog/ports.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/ports.ts'
import {
  createOutpatientModule,
  outpatientModule,
  type OutpatientPort,
} from '../src/modules/outpatient/index.ts'
import { PHARMACY_PORT, type PharmacyPort } from '../src/modules/pharmacy/ports.ts'

const countRowSchema = z.object({ count: z.number().int().nonnegative() })
const metadataRowSchema = z.object({ key: z.string(), value: z.string() })
const traceRowSchema = z.object({
  operation: z.string(),
  outcome: z.string(),
  sequence: z.number().int(),
})

interface TestHarness {
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly hooks: InTransactionHookRegistry
  readonly commands: CommandExecutor
  readonly uow: SqliteUnitOfWork
  readonly context: ActorContext
  close(): void
}

async function createTestHarness(tempDirs: string[]): Promise<TestHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-tx-hooks-'))
  tempDirs.push(dir)
  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: join(dir, 'clinmesh.sqlite'),
  })
  applyMigrations(database)
  const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
  new WorkspaceRepository(database).install({
    ...repositoryContext,
    scenarioId: 'tx-hooks-scenario',
    scenarioRunId: 'run-001',
    workspaceName: '同事务钩子测试空间',
  })
  const now = () => new Date('2026-08-24T01:00:00.000Z')
  const fhir = new FhirRepository(database, { now })
  const hooks = new InTransactionHookRegistry({ database })
  const commands = new CommandExecutor(database, fhir, {
    inTransactionHooks: hooks,
    now,
  })
  const uow = new SqliteUnitOfWork({
    commands,
    database,
    fhir,
    inTransactionHooks: hooks,
    now,
  })
  const context: ActorContext = {
    actorId: 'actor-doctor',
    organizationId: 'org-clinmesh',
    practitionerId: 'practitioner-doctor',
    practitionerRoleId: 'role-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-001',
    ...repositoryContext,
  }
  return {
    database,
    fhir,
    hooks,
    commands,
    uow,
    context,
    close: () => database.close(),
  }
}

describe('InTransactionHookRegistry & CommandExecutor integration', () => {
  const tempDirs: string[] = []
  const closeCallbacks: Array<() => void> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      closeCallbacks.pop()!()
    }
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('executes hooks synchronously in deterministic order inside the command transaction and skips re-firing on idempotent replay', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const REPORT_HOOK = createInTransactionHookToken<{ readonly caseId: string; readonly reportId: string }>(
      'diagnostics.test.report-published',
      { publisherModuleId: 'diagnostics' },
    )

    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [REPORT_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [REPORT_HOOK] },
      { id: 'agent-runtime', layer: 4, subscribesHooks: [REPORT_HOOK] },
    ])
    harness.hooks.validateDeclarations()

    const executionOrder: string[] = []

    // 故意先注册 L4 再注册 L2，验证执行顺序按（层级升序、模块名升序、注册序升序）确定。
    harness.hooks.register(REPORT_HOOK, {
      subscriberModuleId: 'agent-runtime',
      handler: (payload, hookCtx) => {
        expect(hookCtx.database.driver.inTransaction).toBe(true)
        expect(harness.hooks.isExecuting).toBe(true)
        expect(isInTransactionHookExecuting(harness.database)).toBe(true)
        executionOrder.push('agent-runtime-1')
        hookCtx.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run('hook:agent-runtime', `${payload.caseId}:${payload.reportId}`)
      },
    })
    harness.hooks.register(REPORT_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookCtx) => {
        expect(hookCtx.database.driver.inTransaction).toBe(true)
        expect(hookCtx.transaction).toBeDefined()
        executionOrder.push('outpatient-1')
        hookCtx.transaction!.fhir.create(harness.context, {
          resourceType: 'Observation',
          id: 'obs-from-hook',
          status: 'final',
          code: { text: `ReportCard ${payload.reportId}` },
        })
        hookCtx.transaction!.enqueue({
          dedupKey: `hook-outbox-${payload.reportId}`,
          kind: 'hook-side-effect',
          payload: { caseId: payload.caseId },
        })
      },
    })
    harness.hooks.register(REPORT_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookCtx) => {
        executionOrder.push('outpatient-2')
        hookCtx.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run('hook:outpatient-2', payload.reportId)
      },
    })

    const runCommand = () => harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ patientId: z.string() }),
      expectedVersions: {},
      idempotencyKey: 'commit-hook-001',
      input: { reportId: 'report-101' },
      operation: 'diagnostics.report.issue',
    }, (transaction) => {
      const patient = transaction.fhir.create(harness.context, {
        resourceType: 'Patient',
        id: 'patient-hook-commit',
        name: [{ text: '同事务落库患者' }],
      })
      transaction.publishHook(REPORT_HOOK, {
        caseId: 'case-001',
        reportId: 'report-101',
      })
      return {
        data: { patientId: patient.id },
        effects: [{
          kind: 'created' as const,
          reference: `Patient/${patient.id}`,
          versionId: patient.meta?.versionId ?? '1',
        }],
      }
    })

    const first = runCommand()
    expect(executionOrder).toEqual(['outpatient-1', 'outpatient-2', 'agent-runtime-1'])
    expect(harness.database.driver.inTransaction).toBe(false)
    expect(harness.hooks.isExecuting).toBe(false)
    expect(isInTransactionHookExecuting(harness.database)).toBe(false)

    // 命令写入与所有钩子写入原子提交落库。
    expect(harness.fhir.read(harness.context, 'Patient', 'patient-hook-commit').id).toBe('patient-hook-commit')
    expect(harness.fhir.read(harness.context, 'Observation', 'obs-from-hook').id).toBe('obs-from-hook')
    const metaRows = z.array(metadataRowSchema).parse(
      harness.database.driver.prepare(
        `SELECT key, value FROM runtime_metadata WHERE key LIKE 'hook:%' ORDER BY key`,
      ).all(),
    )
    expect(metaRows).toEqual([
      { key: 'hook:agent-runtime', value: 'case-001:report-101' },
      { key: 'hook:outpatient-2', value: 'report-101' },
    ])
    expect(new OutboxRepository(harness.database).list(harness.context)).toHaveLength(1)
    expect(new AuditQuery(harness.database).list(harness.context)).toMatchObject([{
      operation: 'diagnostics.report.issue',
      outcome: 'success',
      sequence: 1,
    }])

    // 幂等重放不重复触发钩子。
    const replay = runCommand()
    expect(replay).toEqual(first)
    expect(executionOrder).toEqual(['outpatient-1', 'outpatient-2', 'agent-runtime-1'])
  })

  it('rolls back command writes, earlier hook writes, receipt, and success audit when a hook throws, retaining exactly one failed audit & trace', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const REPORT_HOOK = createInTransactionHookToken<{ readonly caseId: string }>(
      'diagnostics.test.rollback-hook',
      { publisherModuleId: 'diagnostics' },
    )

    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [REPORT_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [REPORT_HOOK] },
      { id: 'agent-runtime', layer: 4, subscribesHooks: [REPORT_HOOK] },
    ])

    // L2 钩子先写入业务数据、FHIR 与 Outbox；随后 L4 钩子抛错，整条命令事务必须完全回滚。
    harness.hooks.register(REPORT_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookCtx) => {
        hookCtx.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run('hook:earlier-write', payload.caseId)
        hookCtx.transaction!.fhir.create(harness.context, {
          resourceType: 'Observation',
          id: 'obs-earlier-hook',
          status: 'final',
          code: { text: 'Must roll back' },
        })
        hookCtx.transaction!.enqueue({
          dedupKey: 'earlier-hook-outbox',
          kind: 'earlier-hook',
          payload,
        })
      },
    })
    harness.hooks.register(REPORT_HOOK, {
      subscriberModuleId: 'agent-runtime',
      handler: () => {
        throw new Error('injected hook failure')
      },
    })

    expect(() => harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ patientId: z.string() }),
      expectedVersions: {},
      idempotencyKey: 'rollback-hook-001',
      input: { caseId: 'case-rollback' },
      operation: 'diagnostics.report.rollback-check',
    }, (transaction) => {
      transaction.fhir.create(harness.context, {
        resourceType: 'Patient',
        id: 'patient-rollback-check',
        name: [{ text: '应整体回滚患者' }],
      })
      harness.database.driver.prepare(
        'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
      ).run('command:write-before-hook', 'must-not-persist')
      transaction.enqueue({
        dedupKey: 'command-outbox-rollback',
        kind: 'command-outbox',
        payload: { caseId: 'case-rollback' },
      })
      transaction.publishHook(REPORT_HOOK, { caseId: 'case-rollback' })
      return {
        data: { patientId: 'patient-rollback-check' },
        effects: [{
          kind: 'created' as const,
          reference: 'Patient/patient-rollback-check',
          versionId: '1',
        }],
      }
    })).toThrow('injected hook failure')

    expect(harness.database.driver.inTransaction).toBe(false)
    expect(harness.hooks.isExecuting).toBe(false)
    expect(isInTransactionHookExecuting(harness.database)).toBe(false)

    // 1. 无命令回执与无 command_effect
    const receiptCount = countRowSchema.parse(
      harness.database.driver.prepare('SELECT COUNT(*) AS count FROM command_receipt').get(),
    ).count
    const effectCount = countRowSchema.parse(
      harness.database.driver.prepare('SELECT COUNT(*) AS count FROM command_effect').get(),
    ).count
    expect(receiptCount).toBe(0)
    expect(effectCount).toBe(0)

    // 2. 命令写入与先执行钩子写入全部回滚
    expect(() => harness.fhir.read(harness.context, 'Patient', 'patient-rollback-check')).toThrow()
    expect(() => harness.fhir.read(harness.context, 'Observation', 'obs-earlier-hook')).toThrow()
    const remainingMeta = z.array(metadataRowSchema).parse(
      harness.database.driver.prepare(
        `SELECT key, value FROM runtime_metadata WHERE key IN ('command:write-before-hook', 'hook:earlier-write')`,
      ).all(),
    )
    expect(remainingMeta).toEqual([])
    expect(new OutboxRepository(harness.database).list(harness.context)).toEqual([])

    // 3. 无成功审计，恰留一条 outcome = 'failed' 审计、FHIR AuditEvent 与 action_trace
    const audits = new AuditQuery(harness.database).list(harness.context)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      operation: 'diagnostics.report.rollback-check',
      outcome: 'failed',
      sequence: 1,
    })
    expect(harness.fhir.search(
      harness.context,
      'AuditEvent',
      new URLSearchParams('_total=accurate'),
    )).toMatchObject({
      resources: [{ outcome: { code: { code: '8' } } }],
      total: 1,
    })
    const traces = z.array(traceRowSchema).parse(
      harness.database.driver.prepare(
        `SELECT operation, outcome, sequence FROM action_trace WHERE workspace_id = ? AND epoch = ?`,
      ).all(harness.context.workspaceId, harness.context.epoch),
    )
    expect(traces).toEqual([{
      operation: 'diagnostics.report.rollback-check',
      outcome: 'failed',
      sequence: 1,
    }])
  })

  it('forbids CommandExecutor reentry (same or separate instance on same DB) while allowing UnitOfWork SAVEPOINT writes inside hooks', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const REENTRY_HOOK = createInTransactionHookToken<{ readonly mode: 'execute' | 'second-executor' | 'savepoint-and-guards' }>(
      'diagnostics.test.reentry-check',
      { publisherModuleId: 'diagnostics' },
    )

    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [REENTRY_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [REENTRY_HOOK] },
    ])

    const secondExecutor = new CommandExecutor(harness.database, harness.fhir)
    const caughtErrors: string[] = []

    harness.hooks.register(REENTRY_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookCtx) => {
        if (payload.mode === 'execute') {
          harness.commands.execute({
            context: harness.context,
            dataSchema: z.object({ ok: z.boolean() }),
            expectedVersions: {},
            idempotencyKey: 'nested-cmd-001',
            input: {},
            operation: 'outpatient.nested-forbidden',
          }, () => ({ data: { ok: true }, effects: [] }))
          return
        }
        if (payload.mode === 'second-executor') {
          secondExecutor.execute({
            context: harness.context,
            dataSchema: z.object({ ok: z.boolean() }),
            expectedVersions: {},
            idempotencyKey: 'nested-cmd-002',
            input: {},
            operation: 'outpatient.nested-second-executor',
          }, () => ({ data: { ok: true }, effects: [] }))
          return
        }

        // 验证 replayIfExists / auditRead / recordAuditEvent 也全部确定性拒绝重入，且不破坏外层事务。
        for (const attempt of [
          () => harness.commands.replayIfExists({
            context: harness.context,
            dataSchema: z.object({ ok: z.boolean() }),
            expectedVersions: {},
            idempotencyKey: 'replay-reentry',
            input: {},
            operation: 'outpatient.replay-reentry',
          }),
          () => harness.commands.auditRead(harness.context, 'outpatient.read-reentry', {}, 'success'),
          () => harness.commands.recordAuditEvent(harness.context, 'outpatient.audit-reentry', {}, 'success'),
        ]) {
          try {
            attempt()
          } catch (error) {
            if (error instanceof InTransactionHookError) {
              caughtErrors.push(error.code)
            } else {
              throw error
            }
          }
        }

        // 在钩子内通过 UnitOfWork.runInTransaction（SQLite SAVEPOINT）直接写入是允许且事务安全的。
        harness.uow.runInTransaction(() => {
          hookCtx.database.driver.prepare(
            'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
          ).run('hook:savepoint-ok', 'committed-with-outer')
        })
      },
    })

    // 1. 同实例重入 CommandExecutor.execute -> 抛出确定性错误并整体回滚
    let thrownSame: unknown
    try {
      harness.commands.execute({
        context: harness.context,
        dataSchema: z.object({ ok: z.boolean() }),
        expectedVersions: {},
        idempotencyKey: 'outer-reentry-1',
        input: { mode: 'execute' },
        operation: 'diagnostics.reentry-same',
      }, (transaction) => {
        harness.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run('outer:reentry-1', 'must-rollback')
        transaction.publishHook(REENTRY_HOOK, { mode: 'execute' })
        return { data: { ok: true }, effects: [] }
      })
    } catch (error) {
      thrownSame = error
    }
    expect(thrownSame).toBeInstanceOf(InTransactionHookError)
    expect((thrownSame as InTransactionHookError).code).toBe('IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN')
    expect(harness.database.driver.inTransaction).toBe(false)
    expect(
      harness.database.driver.prepare(`SELECT value FROM runtime_metadata WHERE key = 'outer:reentry-1'`).get(),
    ).toBeUndefined()
    expect(
      countRowSchema.parse(harness.database.driver.prepare('SELECT COUNT(*) AS count FROM command_receipt').get()).count,
    ).toBe(0)

    // 2. 共享同一数据库的第二个 CommandExecutor 实例同样被拒绝重入
    let thrownSecond: unknown
    try {
      harness.commands.execute({
        context: harness.context,
        dataSchema: z.object({ ok: z.boolean() }),
        expectedVersions: {},
        idempotencyKey: 'outer-reentry-2',
        input: { mode: 'second-executor' },
        operation: 'diagnostics.reentry-second',
      }, (transaction) => {
        transaction.publishHook(REENTRY_HOOK, { mode: 'second-executor' })
        return { data: { ok: true }, effects: [] }
      })
    } catch (error) {
      thrownSecond = error
    }
    expect(thrownSecond).toBeInstanceOf(InTransactionHookError)
    expect((thrownSecond as InTransactionHookError).code).toBe('IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN')

    const failedAudits = new AuditQuery(harness.database).list(harness.context)
    expect(failedAudits).toHaveLength(2)
    expect(failedAudits.every(item => item.outcome === 'failed')).toBe(true)

    // 3. 其它入口同样拒绝重入，而 UnitOfWork SAVEPOINT 写入随外层提交落库
    harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'outer-savepoint-3',
      input: { mode: 'savepoint-and-guards' },
      operation: 'diagnostics.savepoint-ok',
    }, (transaction) => {
      transaction.publishHook(REENTRY_HOOK, { mode: 'savepoint-and-guards' })
      return { data: { ok: true }, effects: [] }
    })
    expect(caughtErrors).toEqual([
      'IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN',
      'IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN',
      'IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN',
    ])
    const saved = metadataRowSchema.parse(
      harness.database.driver.prepare(`SELECT key, value FROM runtime_metadata WHERE key = 'hook:savepoint-ok'`).get(),
    )
    expect(saved.value).toBe('committed-with-outer')
  })

  it('rejects publishing outside a transaction, unmanaged CommandTransaction.publishHook, and async/thenable hook handlers', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const GUARD_HOOK = createInTransactionHookToken<{ readonly tag: string }>(
      'diagnostics.test.guard-hook',
      { publisherModuleId: 'diagnostics' },
    )

    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [GUARD_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [GUARD_HOOK] },
    ])

    // 1. 事务外发布直接拒绝
    let outsideError: unknown
    try {
      harness.hooks.publish(GUARD_HOOK, { tag: 'no-tx' })
    } catch (error) {
      outsideError = error
    }
    expect(outsideError).toBeInstanceOf(InTransactionHookError)
    expect((outsideError as InTransactionHookError).code).toBe('OUTSIDE_TRANSACTION')

    // 2. 未绑定注册表的独立 CommandTransaction 拒绝 publishHook
    const standaloneTx = new CommandTransaction(harness.database, harness.fhir, harness.context, () => new Date())
    expect(() => standaloneTx.publishHook(GUARD_HOOK, { tag: 'standalone' })).toThrow(InTransactionHookError)

    // 3. 异步/thenable 钩子在运行期被拒绝且触发整事务回滚
    const asyncHandler = (
      payload: { readonly tag: string },
      hookCtx: InTransactionHookContext,
    ) => {
      hookCtx.database.driver.prepare(
        'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
      ).run('hook:async-rollback', payload.tag)
      return Promise.resolve()
    }
    harness.hooks.register(GUARD_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: asyncHandler as unknown as InTransactionHookHandler<{ readonly tag: string }>,
    })

    let asyncError: unknown
    try {
      harness.commands.execute({
        context: harness.context,
        dataSchema: z.object({ ok: z.boolean() }),
        expectedVersions: {},
        idempotencyKey: 'async-hook-001',
        input: {},
        operation: 'diagnostics.async-reject',
      }, (transaction) => {
        transaction.publishHook(GUARD_HOOK, { tag: 'should-rollback' })
        return { data: { ok: true }, effects: [] }
      })
    } catch (error) {
      asyncError = error
    }
    expect(asyncError).toBeInstanceOf(InTransactionHookError)
    expect((asyncError as InTransactionHookError).code).toBe('ASYNC_HOOK_FORBIDDEN')
    expect(
      harness.database.driver.prepare(`SELECT value FROM runtime_metadata WHERE key = 'hook:async-rollback'`).get(),
    ).toBeUndefined()
  })

  it('enforces runtime direction, same-layer acyclicity (self-loop and multi-node), and declaration completeness rules identically to static verification', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const IDENTITY_HOOK = createInTransactionHookToken<{ readonly id: string }>('identity.test.event', { publisherModuleId: 'identity' })
    const BILLING_HOOK = createInTransactionHookToken<{ readonly id: string }>('billing.test.event', { publisherModuleId: 'billing' })
    const DIAG_HOOK = createInTransactionHookToken<{ readonly id: string }>('diagnostics.test.event', { publisherModuleId: 'diagnostics' })
    const OUTPATIENT_HOOK = createInTransactionHookToken<{ readonly id: string }>('outpatient.test.event', { publisherModuleId: 'outpatient' })
    const SIM_HOOK = createInTransactionHookToken<{ readonly id: string }>('case-simulation.test.event', { publisherModuleId: 'case-simulation' })
    const UNDECLARED_HOOK = createInTransactionHookToken<{ readonly id: string }>('diagnostics.test.undeclared', { publisherModuleId: 'diagnostics' })

    // 1. 高层 -> 低层在 declareModule 与 register 均拒绝（L3 -> L2 与 L2 -> L1）
    const dirRegistry = new InTransactionHookRegistry({ database: harness.database })
    dirRegistry.declareModule({ id: 'case-simulation', layer: 3, publishesHooks: [SIM_HOOK] })
    expect(() => dirRegistry.declareModule({
      id: 'outpatient',
      layer: 2,
      subscribesHooks: [SIM_HOOK],
    })).toThrowError(expect.objectContaining({ code: 'HOOK_DIRECTION_VIOLATION' }))
    expect(() => dirRegistry.register(SIM_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({ code: 'HOOK_DIRECTION_VIOLATION' }))

    dirRegistry.declareModule({ id: 'billing', layer: 2, publishesHooks: [BILLING_HOOK] })
    expect(() => dirRegistry.register(BILLING_HOOK, {
      subscriberModuleId: 'identity',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({ code: 'HOOK_DIRECTION_VIOLATION' }))

    // 2. 同层自环与同层多节点环均拒绝，且 declareModule 失败原子回滚不污染状态
    const cycleRegistry = new InTransactionHookRegistry({ database: harness.database })
    expect(() => cycleRegistry.declareModule({
      id: 'diagnostics',
      layer: 2,
      publishesHooks: [DIAG_HOOK],
      subscribesHooks: [DIAG_HOOK],
    })).toThrowError(expect.objectContaining({
      code: 'HOOK_SAME_LAYER_CYCLE',
      cycle: ['diagnostics', 'diagnostics'],
    }))
    expect(cycleRegistry.hasModuleDeclaration('diagnostics')).toBe(false)

    // 3 节点同层环：billing -> diagnostics -> outpatient -> billing
    cycleRegistry.declareModule({ id: 'billing', layer: 2, publishesHooks: [BILLING_HOOK] })
    cycleRegistry.declareModule({ id: 'diagnostics', layer: 2, publishesHooks: [DIAG_HOOK], subscribesHooks: [BILLING_HOOK] })
    cycleRegistry.declareModule({ id: 'outpatient', layer: 2, publishesHooks: [OUTPATIENT_HOOK], subscribesHooks: [DIAG_HOOK] })
    expect(() => cycleRegistry.register(OUTPATIENT_HOOK, {
      subscriberModuleId: 'billing',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({
      code: 'HOOK_SAME_LAYER_CYCLE',
      cycle: ['billing', 'diagnostics', 'outpatient', 'billing'],
    }))

    // 2 节点同层环在 declareModule 也被拦截
    const twoNodeCycleRegistry = new InTransactionHookRegistry({ database: harness.database })
    twoNodeCycleRegistry.declareModule({ id: 'diagnostics', layer: 2, publishesHooks: [DIAG_HOOK], subscribesHooks: [OUTPATIENT_HOOK] })
    expect(() => twoNodeCycleRegistry.declareModule({
      id: 'outpatient',
      layer: 2,
      publishesHooks: [OUTPATIENT_HOOK],
      subscribesHooks: [DIAG_HOOK],
    })).toThrowError(expect.objectContaining({
      code: 'HOOK_SAME_LAYER_CYCLE',
      cycle: ['diagnostics', 'outpatient', 'diagnostics'],
    }))

    // 3. 未声明发布/订阅与发布方不匹配均拒绝
    const declRegistry = new InTransactionHookRegistry({ database: harness.database })
    expect(() => declRegistry.declareModule({
      id: 'outpatient',
      layer: 2,
      publishesHooks: [DIAG_HOOK],
    })).toThrowError(expect.objectContaining({ code: 'PUBLISHER_MISMATCH' }))

    declRegistry.declareModule({ id: 'diagnostics', layer: 2, publishesHooks: [DIAG_HOOK] })
    declRegistry.declareModule({ id: 'outpatient', layer: 2, subscribesHooks: [UNDECLARED_HOOK] })

    // 校验发布声明缺失
    expect(() => declRegistry.validateDeclarations()).toThrowError(
      expect.objectContaining({ code: 'HOOK_NOT_DECLARED_FOR_PUBLISH' }),
    )
    expect(() => declRegistry.register(UNDECLARED_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({ code: 'HOOK_NOT_DECLARED_FOR_PUBLISH' }))

    // 校验订阅声明缺失
    expect(() => declRegistry.register(DIAG_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({ code: 'HOOK_NOT_DECLARED_FOR_SUBSCRIBE' }))

    // 校验伪造同 id 不同 publisherModuleId 的令牌
    const SPOOFED_DIAG_HOOK = createInTransactionHookToken<{ readonly id: string }>('diagnostics.test.event', {
      publisherModuleId: 'billing',
    })
    expect(() => declRegistry.register(SPOOFED_DIAG_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })).toThrowError(expect.objectContaining({ code: 'PUBLISHER_MISMATCH' }))

    // 校验未声明发布的钩子在事务内 publish 同样拒绝
    expect(() => harness.uow.runInTransaction(() => {
      declRegistry.publish(UNDECLARED_HOOK, { id: 'x' })
    })).toThrowError(expect.objectContaining({ code: 'HOOK_NOT_DECLARED_FOR_PUBLISH' }))

    // 4. 合规低层 -> 高层（L1 -> L2, L1 -> L4）与同层无环链（L2 billing -> diagnostics -> outpatient -> inpatient）全部放行
    const validRegistry = new InTransactionHookRegistry({
      database: harness.database,
      declarations: [
        { id: 'identity', layer: 1, publishesHooks: [IDENTITY_HOOK] },
        { id: 'billing', layer: 2, publishesHooks: [BILLING_HOOK], subscribesHooks: [IDENTITY_HOOK] },
        { id: 'diagnostics', layer: 2, publishesHooks: [DIAG_HOOK], subscribesHooks: [BILLING_HOOK] },
        { id: 'outpatient', layer: 2, publishesHooks: [OUTPATIENT_HOOK], subscribesHooks: [DIAG_HOOK, IDENTITY_HOOK] },
        { id: 'inpatient', layer: 2, subscribesHooks: [OUTPATIENT_HOOK] },
        { id: 'agent-runtime', layer: 4, subscribesHooks: [IDENTITY_HOOK] },
      ],
    })
    validRegistry.validateDeclarations()

    const disposer = validRegistry.register(IDENTITY_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })
    validRegistry.register(IDENTITY_HOOK, {
      subscriberModuleId: 'agent-runtime',
      handler: () => undefined,
    })
    validRegistry.register(DIAG_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: () => undefined,
    })
    validRegistry.register(OUTPATIENT_HOOK, {
      subscriberModuleId: 'inpatient',
      handler: () => undefined,
    })
    expect(validRegistry.listenerCount(IDENTITY_HOOK)).toBe(2)
    expect(validRegistry.listRegistrations()).toHaveLength(4)

    disposer()
    disposer()
    expect(validRegistry.listenerCount(IDENTITY_HOOK)).toBe(1)
    expect(validRegistry.unregisterByModule('outpatient')).toBe(1)
    expect(validRegistry.listenerCount(DIAG_HOOK)).toBe(0)

    // 5. SqliteUnitOfWork 拒绝不一致的 commands.inTransactionHooks 与 inTransactionHooks
    expect(() => new SqliteUnitOfWork({
      database: harness.database,
      commands: harness.commands,
      inTransactionHooks: new InTransactionHookRegistry({ database: harness.database }),
    })).toThrow(/mismatched/)
  })

  it('mounts diagnostics -> outpatient report-published hook in ModuleHost link phase (not WorkflowService constructor) and cleans it up on shutdown', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    expect(diagnosticsModule.publishesHooks).toContain(DIAGNOSTICS_REPORT_PUBLISHED_HOOK)
    expect(outpatientModule.subscribesHooks).toContain(DIAGNOSTICS_REPORT_PUBLISHED_HOOK)

    // 1. Standalone WorkflowService still shares/validates inTransactionHooks without registering hooks itself.
    const workflow = new WorkflowService(harness.database, harness.fhir, harness.commands, {
      inTransactionHooks: harness.hooks,
      skipStartupExamVerification: true,
      tokenSecret: 'test-token-secret-for-tx-hooks-wiring',
    })
    expect(workflow.inTransactionHooks).toBe(harness.hooks)
    expect(harness.hooks.listRegistrations()).toEqual([])

    // 非法传入不匹配的 inTransactionHooks 实例时必须立即拒绝。
    expect(() => new WorkflowService(harness.database, harness.fhir, harness.commands, {
      inTransactionHooks: new InTransactionHookRegistry({ database: harness.database }),
      skipStartupExamVerification: true,
      tokenSecret: 'test-token-secret-for-tx-hooks-wiring',
    })).toThrow(/mismatched/)

    // 2. ModuleHost mounts DIAGNOSTICS_REPORT_PUBLISHED_HOOK during outpatient's link() phase.
    const stubDep = <T>(
      id: ModuleDefinition['id'],
      requires: ModuleDefinition['requires'],
      token: NonNullable<ModuleDefinition['providesPorts']>[number],
      impl: T,
    ): ModuleDefinition => {
      const entry = getClinMeshModuleCatalogEntry(id)
      return {
        id,
        layer: entry.layer,
        tier: entry.tier,
        worlds: entry.worlds,
        requires,
        providesPorts: [token],
        register(ctx) {
          ctx.ports.register(token, impl, { providerModuleId: id })
        },
      }
    }

    const appendedCards: Array<{
      readonly hasTransaction: boolean
      readonly caseId: string
      readonly reportName: string
      readonly reportReference: string
    }> = []

    const diagnosticsStub = {
      attachEventBus: () => undefined,
      detachEventBus: () => undefined,
    } as Partial<DiagnosticsPort> as DiagnosticsPort
    const outpatientStub = {
      attachEventBus: () => undefined,
      detachEventBus: () => undefined,
      appendReportCardTurn: (transaction, _context, caseId, input) => {
        appendedCards.push({
          hasTransaction: transaction !== undefined,
          caseId,
          reportName: input.reportName,
          reportReference: input.reportReference,
        })
      },
    } satisfies Partial<OutpatientPort> as unknown as OutpatientPort

    const host = await ModuleHost.boot({
      modules: [
        stubDep('identity', [], IDENTITY_PORT, {} as IdentityPort),
        stubDep('hospital-catalog', ['identity'], HOSPITAL_CATALOG_PORT, {} as HospitalCatalogPort),
        stubDep('billing', ['identity', 'hospital-catalog'], BILLING_PORT, {} as BillingPort),
        stubDep('cds', ['identity', 'hospital-catalog'], CDS_PORT, {} as CdsPort),
        createDiagnosticsModule({ diagnostics: diagnosticsStub }),
        stubDep('pharmacy', ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics'], PHARMACY_PORT, {} as PharmacyPort),
        createOutpatientModule({ outpatient: outpatientStub }),
      ],
      enabledModules: ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics', 'pharmacy', 'outpatient'],
      unitOfWork: harness.uow,
    })

    expect(harness.hooks.listRegistrations()).toEqual([{
      hookId: DIAGNOSTICS_REPORT_PUBLISHED_HOOK.id,
      publisherModuleId: 'diagnostics',
      subscriberModuleId: 'outpatient',
      subscriberLayer: 2,
    }])

    // Laboratory report publishes inside a transaction -> invokes outpatient.appendReportCardTurn; non-laboratory ignored.
    harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'link-hook-dispatch-001',
      input: {},
      operation: 'diagnostics.report.publish-test',
    }, (transaction) => {
      transaction.publishHook(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
        context: harness.context,
        caseId: 'case-lab-1',
        kind: 'laboratory',
        reportName: '血常规检验',
        reportReference: 'DiagnosticReport/lab-1',
      })
      transaction.publishHook(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
        context: harness.context,
        caseId: 'case-img-1',
        kind: 'imaging',
        reportName: '胸部 CT',
        reportReference: 'DiagnosticReport/img-1',
      })
      return { data: { ok: true }, effects: [] }
    })

    expect(appendedCards).toEqual([{
      hasTransaction: true,
      caseId: 'case-lab-1',
      reportName: '血常规检验',
      reportReference: 'DiagnosticReport/lab-1',
    }])

    // 3. host.shutdown() cleanly disposes the link-phase hook registration and undeclares both modules.
    await host.shutdown()
    expect(harness.hooks.listRegistrations()).toEqual([])
    expect(harness.hooks.hasModuleDeclaration('diagnostics')).toBe(false)
    expect(harness.hooks.hasModuleDeclaration('outpatient')).toBe(false)
  })

  it('allows acyclic nested hook publication (H_A -> H_B) and rejects active-hook reentrant cycles (H_A -> H_A and H_A -> H_B -> H_A) with full rollback', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const HOOK_A = createInTransactionHookToken<{ readonly step: string }>('identity.test.nested-a', {
      publisherModuleId: 'identity',
    })
    const HOOK_B = createInTransactionHookToken<{ readonly step: string }>('diagnostics.test.nested-b', {
      publisherModuleId: 'diagnostics',
    })

    harness.hooks.declareModules([
      { id: 'identity', layer: 1, publishesHooks: [HOOK_A] },
      { id: 'diagnostics', layer: 2, publishesHooks: [HOOK_B], subscribesHooks: [HOOK_A] },
      { id: 'outpatient', layer: 2, subscribesHooks: [HOOK_B] },
    ])
    harness.hooks.validateDeclarations()

    const trace: string[] = []
    let reentryMode: 'none' | 'self' | 'indirect' = 'none'

    harness.hooks.register(HOOK_A, {
      subscriberModuleId: 'diagnostics',
      handler: (payload, hookCtx) => {
        trace.push(`A:${payload.step}`)
        hookCtx.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run(`nested:A:${payload.step}`, 'ok')
        if (reentryMode === 'self') {
          hookCtx.transaction!.publishHook(HOOK_A, { step: 'self-loop' })
          return
        }
        hookCtx.transaction!.publishHook(HOOK_B, { step: `${payload.step}->B` })
      },
    })
    harness.hooks.register(HOOK_B, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookCtx) => {
        trace.push(`B:${payload.step}`)
        hookCtx.database.driver.prepare(
          'INSERT INTO runtime_metadata (key, value) VALUES (?, ?)',
        ).run(`nested:B:${payload.step}`, 'ok')
        if (reentryMode === 'indirect') {
          hookCtx.transaction!.publishHook(HOOK_A, { step: 'indirect-loop' })
        }
      },
    })

    // 1. 无环嵌套发布 H_A -> H_B 在同一事务内原子落库。
    harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'nested-acyclic-001',
      input: { step: 'start' },
      operation: 'identity.nested-acyclic',
    }, (transaction) => {
      transaction.publishHook(HOOK_A, { step: 'start' })
      return { data: { ok: true }, effects: [] }
    })
    expect(trace).toEqual(['A:start', 'B:start->B'])
    expect(
      z.array(metadataRowSchema).parse(
        harness.database.driver.prepare(`SELECT key, value FROM runtime_metadata WHERE key LIKE 'nested:%' ORDER BY key`).all(),
      ),
    ).toEqual([
      { key: 'nested:A:start', value: 'ok' },
      { key: 'nested:B:start->B', value: 'ok' },
    ])

    // 2. 直接自重入 H_A -> H_A 抛出 HOOK_REENTRY_CYCLE 并整事务回滚。
    reentryMode = 'self'
    expect(() => harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'nested-self-002',
      input: { step: 'self' },
      operation: 'identity.nested-self',
    }, (transaction) => {
      transaction.publishHook(HOOK_A, { step: 'self' })
      return { data: { ok: true }, effects: [] }
    })).toThrowError(expect.objectContaining({
      code: 'HOOK_REENTRY_CYCLE',
      hookId: HOOK_A.id,
    }))
    expect(
      harness.database.driver.prepare(`SELECT key FROM runtime_metadata WHERE key = 'nested:A:self'`).get(),
    ).toBeUndefined()

    // 3. 间接环重入 H_A -> H_B -> H_A 抛出 HOOK_REENTRY_CYCLE 并整事务回滚，且活跃集 cleanly 清理。
    reentryMode = 'indirect'
    expect(() => harness.commands.execute({
      context: harness.context,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'nested-indirect-003',
      input: { step: 'indirect' },
      operation: 'identity.nested-indirect',
    }, (transaction) => {
      transaction.publishHook(HOOK_A, { step: 'indirect' })
      return { data: { ok: true }, effects: [] }
    })).toThrowError(expect.objectContaining({
      code: 'HOOK_REENTRY_CYCLE',
      hookId: HOOK_A.id,
    }))
    expect(
      harness.database.driver.prepare(`SELECT key FROM runtime_metadata WHERE key LIKE 'nested:%:indirect%'`).all(),
    ).toEqual([])
    expect(harness.hooks.isExecuting).toBe(false)
    expect(isInTransactionHookExecuting(harness.database)).toBe(false)
  })

  it('skips listeners unsubscribed mid-publish (disposer & unregisterByModule) and returns executed count', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const MID_UNSUB_HOOK = createInTransactionHookToken<{ readonly round: number }>('diagnostics.test.mid-unsub', {
      publisherModuleId: 'diagnostics',
    })
    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [MID_UNSUB_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [MID_UNSUB_HOOK] },
      { id: 'agent-runtime', layer: 4, subscribesHooks: [MID_UNSUB_HOOK] },
    ])

    const calls: string[] = []
    let disposeSecond: (() => void) | undefined

    harness.hooks.register(MID_UNSUB_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload) => {
        calls.push(`outpatient-1:r${payload.round}`)
        if (payload.round === 1) {
          disposeSecond?.()
        } else if (payload.round === 2) {
          harness.hooks.unregisterByModule('agent-runtime')
        }
      },
    })
    disposeSecond = harness.hooks.register(MID_UNSUB_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload) => {
        calls.push(`outpatient-2:r${payload.round}`)
      },
    })
    harness.hooks.register(MID_UNSUB_HOOK, {
      subscriberModuleId: 'agent-runtime',
      handler: (payload) => {
        calls.push(`agent-runtime:r${payload.round}`)
      },
    })

    const count1 = harness.uow.runInTransaction(() => harness.hooks.publish(MID_UNSUB_HOOK, { round: 1 }))
    expect(count1).toBe(2)
    expect(calls).toEqual(['outpatient-1:r1', 'agent-runtime:r1'])

    const count2 = harness.uow.runInTransaction(() => harness.hooks.publish(MID_UNSUB_HOOK, { round: 2 }))
    expect(count2).toBe(1)
    expect(calls).toEqual(['outpatient-1:r1', 'agent-runtime:r1', 'outpatient-1:r2'])
  })

  it('rejects mismatched database instances on CommandExecutor & SqliteUnitOfWork and prevents UnhandledPromiseRejection on rejected async hooks', async () => {
    const harnessA = await createTestHarness(tempDirs)
    const harnessB = await createTestHarness(tempDirs)
    closeCallbacks.push(harnessA.close, harnessB.close)

    // 1. 拒绝将绑定至不同数据库实例的 InTransactionHookRegistry 传入 CommandExecutor / SqliteUnitOfWork。
    expect(() => new CommandExecutor(harnessA.database, harnessA.fhir, {
      inTransactionHooks: harnessB.hooks,
    })).toThrow(/different database/)

    expect(() => new SqliteUnitOfWork({
      database: harnessA.database,
      inTransactionHooks: harnessB.hooks,
    })).toThrow(/different database/)

    // 2. 异步拒付钩子抛出 ASYNC_HOOK_FORBIDDEN 且不会产生未处理的 UnhandledPromiseRejection。
    const REJECT_HOOK = createInTransactionHookToken<{ readonly id: string }>('diagnostics.test.rejected-async', {
      publisherModuleId: 'diagnostics',
    })
    harnessA.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [REJECT_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [REJECT_HOOK] },
    ])

    const rejectedHandler = () => Promise.reject(new Error('rejected async hook payload'))
    harnessA.hooks.register(REJECT_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: rejectedHandler as unknown as InTransactionHookHandler<{ readonly id: string }>,
    })

    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      expect(() => harnessA.commands.execute({
        context: harnessA.context,
        dataSchema: z.object({ ok: z.boolean() }),
        expectedVersions: {},
        idempotencyKey: 'rejected-async-001',
        input: {},
        operation: 'diagnostics.rejected-async',
      }, (transaction) => {
        transaction.publishHook(REJECT_HOOK, { id: 'r1' })
        return { data: { ok: true }, effects: [] }
      })).toThrowError(expect.objectContaining({ code: 'ASYNC_HOOK_FORBIDDEN' }))

      await new Promise(resolve => setImmediate(resolve))
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // 3. 编译期类型门禁（NoInfer<Payload> 与 SyncHookResult）验证（不可达分支仅作静态类型检查）。
    if (false as boolean) {
      // @ts-expect-error NoInfer<Payload> rejects mismatched payload shape in publish()
      harnessA.hooks.publish(REJECT_HOOK, { wrongField: 123 })
      // @ts-expect-error SyncHookResult rejects async hook handlers at compile time
      harnessA.hooks.register(REJECT_HOOK, { subscriberModuleId: 'outpatient', handler: async () => undefined })
      harnessA.hooks.register(REJECT_HOOK, {
        subscriberModuleId: 'outpatient',
        // @ts-expect-error NoInfer<Payload> rejects mismatched handler parameter type
        handler: (_payload: { wrongField: number }) => undefined,
      })
    }
  })

  it('undeclares a module cleanly while preserving unrelated declarations and registrations', async () => {
    const harness = await createTestHarness(tempDirs)
    closeCallbacks.push(harness.close)

    const DIAG_HOOK = createInTransactionHookToken<{ readonly seq: number }>('diagnostics.test.undeclare', {
      publisherModuleId: 'diagnostics',
    })
    const BILLING_HOOK = createInTransactionHookToken<{ readonly seq: number }>('billing.test.undeclare', {
      publisherModuleId: 'billing',
    })

    expect(harness.hooks.undeclareModule('agent-runtime')).toBe(false)

    harness.hooks.declareModules([
      { id: 'diagnostics', layer: 2, publishesHooks: [DIAG_HOOK] },
      { id: 'billing', layer: 2, publishesHooks: [BILLING_HOOK] },
      { id: 'outpatient', layer: 2, subscribesHooks: [DIAG_HOOK, BILLING_HOOK] },
      { id: 'agent-runtime', layer: 4, subscribesHooks: [DIAG_HOOK] },
    ])

    const observed: string[] = []
    harness.hooks.register(DIAG_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: payload => { observed.push(`outpatient:diag:${payload.seq}`) },
    })
    harness.hooks.register(DIAG_HOOK, {
      subscriberModuleId: 'agent-runtime',
      handler: payload => { observed.push(`agent:diag:${payload.seq}`) },
    })
    harness.hooks.register(BILLING_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: payload => { observed.push(`outpatient:billing:${payload.seq}`) },
    })

    // Undeclaring a subscriber removes its declaration & registrations while preserving peers.
    expect(harness.hooks.undeclareModule('agent-runtime')).toBe(true)
    expect(harness.hooks.undeclareModule('agent-runtime')).toBe(false)
    expect(harness.hooks.hasModuleDeclaration('agent-runtime')).toBe(false)
    expect(harness.hooks.listenerCount(DIAG_HOOK)).toBe(1)

    harness.uow.runInTransaction(() => {
      harness.hooks.publish(DIAG_HOOK, { seq: 1 })
      harness.hooks.publish(BILLING_HOOK, { seq: 1 })
    })
    expect(observed).toEqual(['outpatient:diag:1', 'outpatient:billing:1'])

    // Re-declaring the previously undeclared module succeeds cleanly.
    harness.hooks.declareModule({ id: 'agent-runtime', layer: 4, subscribesHooks: [DIAG_HOOK] })
    expect(harness.hooks.hasModuleDeclaration('agent-runtime')).toBe(true)

    // Undeclaring a publisher cleans its published tokens and residual registrations without touching unrelated hooks.
    expect(harness.hooks.undeclareModule('diagnostics')).toBe(true)
    expect(harness.hooks.hasModuleDeclaration('diagnostics')).toBe(false)
    expect(harness.hooks.listenerCount(DIAG_HOOK)).toBe(0)
    expect(harness.hooks.listenerCount(BILLING_HOOK)).toBe(1)

    observed.length = 0
    harness.uow.runInTransaction(() => {
      harness.hooks.publish(BILLING_HOOK, { seq: 2 })
    })
    expect(observed).toEqual(['outpatient:billing:2'])
  })
})
