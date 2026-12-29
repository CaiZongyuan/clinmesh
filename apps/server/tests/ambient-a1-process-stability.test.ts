import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

describe('A1 独立 Node 22 子进程稳定性验证', () => {
  it('生产 schedule() 遇到无参 InvalidVisitFactSource 与空消息 Error 时无 unhandledRejection、不卡死在 running、不被 recoverInterrupted 覆写，且后续请求正常完成', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-a1-proc-'))
    const dbPath = join(dir, 'a1.sqlite')
    const serverRoot = resolve(import.meta.dirname, '..')
    try {
      const script = `
import assert from 'node:assert/strict'
import { applyMigrations, openClinMeshDatabase } from './src/infrastructure/sqlite/database.ts'
import { AmbientRunRepository } from './src/modules/agent-runtime/infra/ambient-run-repository.ts'
import { AmbientTriggerService } from './src/modules/agent-runtime/application/ambient-trigger-service.ts'
import { InvalidVisitFactSource } from './src/modules/clinical-evidence/ports.ts'

const unhandled = []
process.on('unhandledRejection', reason => {
  unhandled.push(String(reason))
})

const db = openClinMeshDatabase({ databasePath: ${JSON.stringify(dbPath)}, busyTimeoutMs: 5000 })
applyMigrations(db)
const runs = new AmbientRunRepository(db)

let call = 0
const doctorActor = {
  actorId: 'doc-1',
  actorKind: 'human',
  workspaceId: 'ws-a1',
  epoch: 'ep-1',
  scenarioRunId: 'run-a1',
  roleCode: 'outpatient-doctor',
  practitionerId: 'pr-1',
  practitionerRoleId: 'role-1',
}

const service = new AmbientTriggerService({
  runs,
  readVisitFacts: () => ({ version: 0, facts: [], clues: [] }),
  executeAmbientTurn: async input => input.invoke(),
  collectFacts: async () => {
    call += 1
    if (call === 1) throw new InvalidVisitFactSource()
    if (call === 2) throw new Error('')
    return {
      totalTurns: 1,
      completedTurns: 1,
      pendingTurns: 0,
      failedTurns: 0,
      failedTurnIndices: [],
      extractedTurnIds: ['t-3'],
      failedInThisRun: [],
      telemetry: [],
      latestFactVersion: 1,
      turnProgress: { completed: 1, total: 1, pending: 0, failed: 0 },
    }
  },
  modelExecution: {
    consultationModel: 'synthetic-a1',
    rawChatCompletions: {
      supportsUsageAccounting: true,
      completeJson: async () => ({
        model: 'synthetic-a1',
        content: JSON.stringify({ summaryZh: 'ok', proposals: [] }),
      }),
    },
    bindModel: async (_ws, _task, model) => model,
    createGenerationSignal: () => AbortSignal.timeout(5000),
  },
  resolveOutpatient: () => ({
    doctorCaseDetail: () => ({
      caseId: 'case-a1',
      status: 'in-progress',
      patient: { id: 'pat-a1', name: '合成A1', gender: 'male', birthDate: '1980-01-01' },
      encounter: { id: 'enc-a1', status: 'in-progress', versionId: '1' },
      consultation: { version: 1, turns: [] },
    }),
  }),
  resolveClinicalProposal: () => ({
    readChangeset: () => ({ subjectKind: 'outpatient', subjectId: 'case-a1', changeset: null }),
  }),
  resolveClinicalEvidence: () => undefined,
  resolveCds: () => undefined,
  resolveVoice: () => undefined,
})

// 模拟生产路径：不调用 waitForIdle()，仅调用 schedule() 后等待事件循环落定。
const r1 = service.schedule(doctorActor, 'case-a1', 'consultation-answer')
assert.ok(r1)
await new Promise(resolve => setTimeout(resolve, 150))

const r2 = service.schedule(doctorActor, 'case-a1', 'consultation-answer')
assert.ok(r2)
await new Promise(resolve => setTimeout(resolve, 150))

// 调用 recoverInterrupted 校验不会覆写已知 failed 状态。
const recovered = runs.recoverInterrupted(new Date().toISOString())
assert.equal(recovered, 0)

// 第三次调用必须正常运行成功。
const r3 = service.schedule(doctorActor, 'case-a1', 'manual-retry', { force: true })
assert.ok(r3)
await new Promise(resolve => setTimeout(resolve, 150))

const rows = runs.list('ws-a1::ep-1::case-a1')
const row1 = rows.find(item => item.runId === r1.runId)
const row2 = rows.find(item => item.runId === r2.runId)
const row3 = rows.find(item => item.runId === r3.runId)
assert.equal(row1?.status, 'failed')
assert.equal(row1?.errorCode, 'INVALID_VISIT_FACT_SOURCE')
assert.ok(row1?.errorMessage && row1.errorMessage !== '后台整理服务已停止')
assert.equal(row2?.status, 'failed')
assert.equal(row2?.errorCode, 'AMBIENT_RUN_FAILED')
assert.ok(row2?.errorMessage && row2.errorMessage !== '后台整理服务已停止')
assert.equal(row3?.status, 'completed')
assert.equal(row3?.outcome, 'no-changes')
assert.equal(unhandled.length, 0)
db.close()
console.log(JSON.stringify({ ok: true, unhandled: unhandled.length, statuses: [row1.status, row2.status, row3.status], errorCodes: [row1.errorCode, row2.errorCode] }))
`
      const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: serverRoot,
        timeout: 20_000,
      })
      expect(stderr).not.toContain('UnhandledPromiseRejection')
      const summary = JSON.parse(stdout.trim().split('\n').at(-1)!)
      expect(summary).toEqual({
        ok: true,
        unhandled: 0,
        statuses: ['failed', 'failed', 'completed'],
        errorCodes: ['INVALID_VISIT_FACT_SOURCE', 'AMBIENT_RUN_FAILED'],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
