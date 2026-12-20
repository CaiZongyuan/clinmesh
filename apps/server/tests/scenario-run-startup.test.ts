import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { NON_OPTIONAL_MODULE_IDS, SqliteEpochClockStateStore } from '../src/kernel/index.ts'
import { AGENT_RUNTIME_PORT } from '../src/modules/agent-runtime/index.ts'
import { OUTPATIENT_PORT } from '../src/modules/outpatient/index.ts'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const active = { workspaceId: 'workspace-active', epoch: 'epoch-1', scenarioRunId: 'custom-active-run' }
const completed = { workspaceId: 'workspace-completed', epoch: 'epoch-1', scenarioRunId: 'custom-completed-run' }
const candidateScenarioId = 'candidate-fever-outpatient-v3'

describe('runtime startup and reads with a missing active Scenario Run', () => {
  let directory: string
  let databasePath: string
  let runtime: ClinMeshSliceRuntime | undefined

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'clinmesh-scenario-run-startup-'))
    databasePath = join(directory, 'operational.sqlite')
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath })
    try {
      applyMigrations(database)
      const workspaces = new WorkspaceRepository(database)
      for (const scope of [active, completed]) {
        workspaces.install({
          ...scope,
          scenarioId: candidateScenarioId,
          workspaceName: scope.workspaceId,
          worldMode: 'sandbox',
        })
      }
      database.driver.prepare(`
        UPDATE scenario_run SET status = 'completed'
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
      `).run(completed.workspaceId, completed.epoch, completed.scenarioRunId)
    } finally {
      database.close()
    }
  })

  afterEach(async () => {
    try {
      await runtime?.close()
    } finally {
      runtime = undefined
      await rm(directory, { recursive: true, force: true })
    }
  })

  async function boot(withSimulation: boolean): Promise<ClinMeshSliceRuntime> {
    runtime = await createClinMeshRuntime({
      assembly: {
        worldMode: 'sandbox',
        capabilityScope: 'full-hospital',
        enabledModules: withSimulation ? NON_OPTIONAL_MODULE_IDS : ['hospital-catalog'],
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-scenario-startup-auth-secret',
      cursorSecret: 'synthetic-scenario-startup-cursor-secret',
      databasePath,
      dataGovernance: { syncOnBoot: false },
      demoPassword: 'synthetic-scenario-startup-password',
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    return runtime
  }

  it.each([
    { module: 'case-simulation', withSimulation: true, scenarioId: candidateScenarioId },
    { module: 'hospital-catalog', withSimulation: false, scenarioId: 'slice-bootstrap' },
  ])('$module seeds only the workspace with an active run', async ({ module, withSimulation, scenarioId }) => {
    const { bootedModules, database } = await boot(withSimulation)
    expect(bootedModules).toContain(module)
    expect(bootedModules.includes('case-simulation')).toBe(withSimulation)
    const clock = new SqliteEpochClockStateStore(database)
    expect(clock.readEpochState(active)).toMatchObject({ ...active, scenarioId })
    expect(clock.hasEpochState(completed.workspaceId, completed.epoch)).toBe(false)
    const runs = database.driver.prepare('SELECT scenario_run_id, status FROM scenario_run ORDER BY scenario_run_id').all()
    expect(runs).toEqual([
      { scenario_run_id: active.scenarioRunId, status: 'active' },
      { scenario_run_id: completed.scenarioRunId, status: 'completed' },
    ])
  })

  it('reads clinician-visible details with the real active run and skips the read without one', async () => {
    const server = await boot(true)
    const reader = server.resolvePort(AGENT_RUNTIME_PORT).visibleCaseReader
    const detail = doctorCaseDetailSchema.parse({
      allergies: [],
      caseId: 'synthetic-case',
      encounter: { id: 'synthetic-encounter', status: 'in-progress', versionId: '1' },
      patient: {
        id: 'synthetic-patient', name: '合成测试患者', identifier: 'SYNTHETIC', synthetic: true, versionId: '1',
      },
      presentation: null,
      priorFacts: [],
      registrationNumber: null,
      status: 'first-visit',
      taskId: 'synthetic-task',
      taskVersion: '1',
    })
    const readDetail = vi.spyOn(server.resolvePort(OUTPATIENT_PORT), 'doctorCaseDetail').mockReturnValue(detail)
    try {
      const scope = {
        caseId: detail.caseId,
        encounterId: detail.encounter.id,
        epoch: active.epoch,
        roleCode: 'outpatient-doctor',
      } as const
      expect(reader?.readVisibleCaseSummary({ ...scope, workspaceId: active.workspaceId })).toContain(detail.patient.name)
      expect(readDetail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...active, roleCode: scope.roleCode }), detail.caseId,
      )
      expect(reader?.readVisibleCaseSummary({ ...scope, workspaceId: completed.workspaceId }))
        .toBe('无法读取当前病例的医生可见摘要（病例不存在或当前角色无权限）。')
      expect(readDetail).toHaveBeenCalledTimes(1)
    } finally {
      readDetail.mockRestore()
    }
  })
})
