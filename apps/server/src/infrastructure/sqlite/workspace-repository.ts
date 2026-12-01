import { z } from 'zod'
import type { ClinMeshDatabase } from './database.ts'
import type { RepositoryContext } from './fhir-repository.ts'

const workspaceStateRowSchema = z.object({
  workspace_id: z.string(),
  active_epoch: z.string().nullable(),
  policy_version: z.number().int(),
})

const scenarioRunIdRowSchema = z.object({
  scenario_run_id: z.string(),
})

const scenarioRunStatusRowSchema = z.object({
  status: z.string(),
})

const activeWorkspaceRowSchema = z.object({
  workspaceId: z.string(),
  epoch: z.string(),
  scenarioRunId: z.string(),
})

export interface InstallWorkspaceInput extends RepositoryContext {
  scenarioId: string
  scenarioRunId: string
  workspaceName: string
}

interface CurrentContextStatus {
  epoch_state: string
  run_status: string
}

export class WorkspaceContextError extends Error {
  readonly code = 'CONTEXT_INACTIVE'
}

export class WorkspaceRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  install(input: InstallWorkspaceInput): void {
    const now = new Date().toISOString()
    this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      this.#database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, ?, NULL, ?)
      `).run(input.workspaceId, input.workspaceName, now)
      this.#database.driver.prepare(`
        INSERT INTO workspace_epoch (
          workspace_id, epoch, state, scenario_id, created_at, activated_at
        ) VALUES (?, ?, 'active', ?, ?, ?)
      `).run(input.workspaceId, input.epoch, input.scenarioId, now, now)
      this.#database.driver.prepare(`
        INSERT INTO scenario_run (
          workspace_id, epoch, scenario_run_id, scenario_id, status, started_at
        ) VALUES (?, ?, ?, ?, 'active', ?)
      `).run(input.workspaceId, input.epoch, input.scenarioRunId, input.scenarioId, now)
      this.#database.driver.prepare(`
        UPDATE workspace SET active_epoch = ? WHERE workspace_id = ?
      `).run(input.epoch, input.workspaceId)
      this.#database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 0, ?)
      `).run(input.workspaceId, input.epoch, '0'.repeat(64))
      this.#database.driver.exec('COMMIT')
    } catch (error) {
      this.#database.driver.exec('ROLLBACK')
      throw error
    }
  }

  assertActive(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#findCurrentContextStatus(context, scenarioRunId)
    if (row === undefined || row.epoch_state !== 'active' || row.run_status !== 'active') {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is not active')
    }
  }

  assertCurrent(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#findCurrentContextStatus(context, scenarioRunId)
    if (row === undefined || row.epoch_state !== 'active') {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is not current')
    }
  }

  #findCurrentContextStatus(
    context: RepositoryContext,
    scenarioRunId: string,
  ): CurrentContextStatus | undefined {
    return this.#database.driver.prepare(`
      SELECT epoch.state AS epoch_state, run.status AS run_status
      FROM workspace
      JOIN workspace_epoch AS epoch
        ON epoch.workspace_id = workspace.workspace_id
       AND epoch.epoch = workspace.active_epoch
      JOIN scenario_run AS run
        ON run.workspace_id = epoch.workspace_id
       AND run.epoch = epoch.epoch
      WHERE workspace.workspace_id = ?
        AND workspace.active_epoch = ?
        AND run.scenario_run_id = ?
    `).get(context.workspaceId, context.epoch, scenarioRunId) as CurrentContextStatus | undefined
  }

  assertKnown(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#database.driver.prepare(`
      SELECT 1
      FROM workspace_epoch AS epoch
      JOIN scenario_run AS run
        ON run.workspace_id = epoch.workspace_id
       AND run.epoch = epoch.epoch
      WHERE epoch.workspace_id = ? AND epoch.epoch = ?
        AND run.scenario_run_id = ?
    `).get(context.workspaceId, context.epoch, scenarioRunId)
    if (row === undefined) {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is unknown')
    }
  }

  getWorkspaceState(workspaceId: string): {
    readonly workspaceId: string
    readonly activeEpoch: string | null
    readonly policyVersion: number
  } | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT workspace_id, active_epoch, policy_version
      FROM workspace
      WHERE workspace_id = ?
    `).get(workspaceId)
    if (raw === undefined) return undefined
    const row = workspaceStateRowSchema.parse(raw)
    return {
      workspaceId: row.workspace_id,
      activeEpoch: row.active_epoch,
      policyVersion: row.policy_version,
    }
  }

  getActiveScenarioRunId(workspaceId: string, epoch: string): string | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT scenario_run_id
      FROM scenario_run
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY started_at DESC, scenario_run_id DESC
      LIMIT 1
    `).get(workspaceId, epoch)
    if (raw === undefined) return undefined
    return scenarioRunIdRowSchema.parse(raw).scenario_run_id
  }

  getScenarioRunStatus(workspaceId: string, epoch: string, scenarioRunId: string): string | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT status
      FROM scenario_run
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
    `).get(workspaceId, epoch, scenarioRunId)
    if (raw === undefined) return undefined
    return scenarioRunStatusRowSchema.parse(raw).status
  }

  listActiveWorkspaces(): Array<{
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }> {
    const rows = this.#database.driver.prepare(`
      SELECT workspace.workspace_id AS workspaceId, workspace.active_epoch AS epoch,
        run.scenario_run_id AS scenarioRunId
      FROM workspace
      JOIN scenario_run AS run
        ON run.workspace_id = workspace.workspace_id
       AND run.epoch = workspace.active_epoch
      WHERE workspace.active_epoch IS NOT NULL
    `).all()
    return z.array(activeWorkspaceRowSchema).parse(rows)
  }
}
