import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const epochStateWithDefinitionRowSchema = z.object({
  clinical_review_json: z.string().nullable(),
  epoch: z.string().min(1),
  initial_state_hash: z.string().min(1),
  kind: z.enum(['candidate', 'density', 'golden']),
  scenario_id: z.string().min(1),
  scenario_run_id: z.string().min(1),
  seed: z.number().int(),
  virtual_time: z.iso.datetime({ offset: true }),
  workspace_id: z.string().min(1),
}).strict()

export type ScenarioEpochStateWithDefinitionRow = z.infer<typeof epochStateWithDefinitionRowSchema>

export interface ScenarioDefinitionSeedRow {
  readonly clinicalReviewJson: string | null
  readonly kind: 'candidate' | 'density' | 'golden'
  readonly scenarioId: string
  readonly schemaVersion: string
  readonly version: string
}

/**
 * Infrastructure SQLite repository strictly scoped to `case-simulation`-owned
 * scenario lifecycle & reset tables:
 * `scenario_definition`, `scenario_epoch_state`, `scenario_hidden_fact`,
 * `scenario_reveal_policy`, `scenario_simulator_rule`, `scenario_generation_job`,
 * `patient_persona_job`, `synthetic_patient_profile`, `synthetic_case_instance`.
 */
export class ScenarioRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  installDefinitions(definitions: readonly ScenarioDefinitionSeedRow[]): void {
    const insert = this.#database.driver.prepare(`
      INSERT OR IGNORE INTO scenario_definition (
        scenario_id, version, kind, schema_version, clinical_review_json
      ) VALUES (?, ?, ?, ?, ?)
    `)
    for (const def of definitions) {
      insert.run(
        def.scenarioId,
        def.version,
        def.kind,
        def.schemaVersion,
        def.clinicalReviewJson,
      )
    }
  }

  hasEpochState(workspaceId: string, epoch: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM scenario_epoch_state
      WHERE workspace_id = ? AND epoch = ?
      LIMIT 1
    `).get(workspaceId, epoch) !== undefined
  }

  findEpochStateWithDefinition(
    workspaceId: string,
    epoch: string,
    scenarioRunId: string,
  ): ScenarioEpochStateWithDefinitionRow | undefined {
    const row = this.#database.driver.prepare(`
      SELECT
        state.workspace_id,
        state.epoch,
        state.scenario_run_id,
        state.scenario_id,
        definition.kind,
        definition.clinical_review_json,
        state.deterministic_seed AS seed,
        state.virtual_time,
        state.initial_state_hash
      FROM scenario_epoch_state AS state
      JOIN scenario_definition AS definition
        ON definition.scenario_id = state.scenario_id
      WHERE state.workspace_id = ?
        AND state.epoch = ?
        AND state.scenario_run_id = ?
    `).get(workspaceId, epoch, scenarioRunId)
    return row === undefined ? undefined : epochStateWithDefinitionRowSchema.parse(row)
  }

  findVirtualTime(workspaceId: string, epoch: string, scenarioRunId: string): string | undefined {
    return z.object({ virtual_time: z.iso.datetime({ offset: true }) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT virtual_time
        FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
      `).get(workspaceId, epoch, scenarioRunId),
    )?.virtual_time
  }

  seedEpochScenarioRows(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
    readonly scenarioId: string
    readonly seed: number
    readonly virtualTime: string
    readonly initialStateHash: string
    readonly hiddenFacts: ReadonlyArray<{ readonly code: string; readonly value: unknown }>
    readonly revealPolicies: ReadonlyArray<{
      readonly code: string
      readonly factCode: string
      readonly triggerCode: string
    }>
    readonly simulatorRules: ReadonlyArray<{
      readonly code: string
      readonly outcome: string
      readonly simulator: string
    }>
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
        virtual_time, initial_state_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.scenarioRunId,
      input.scenarioId,
      input.seed,
      input.virtualTime,
      input.initialStateHash,
    )
    const insertFact = this.#database.driver.prepare(`
      INSERT INTO scenario_hidden_fact (
        workspace_id, epoch, fact_code, value_json
      ) VALUES (?, ?, ?, ?)
    `)
    for (const fact of input.hiddenFacts) {
      insertFact.run(input.workspaceId, input.epoch, fact.code, JSON.stringify(fact.value))
    }
    const insertPolicy = this.#database.driver.prepare(`
      INSERT INTO scenario_reveal_policy (
        workspace_id, epoch, policy_code, trigger_code, fact_code
      ) VALUES (?, ?, ?, ?, ?)
    `)
    for (const policy of input.revealPolicies) {
      insertPolicy.run(
        input.workspaceId,
        input.epoch,
        policy.code,
        policy.triggerCode,
        policy.factCode,
      )
    }
    const insertRule = this.#database.driver.prepare(`
      INSERT INTO scenario_simulator_rule (
        workspace_id, epoch, simulator, rule_code, outcome, config_json
      ) VALUES (?, ?, ?, ?, ?, '{}')
    `)
    for (const rule of input.simulatorRules) {
      insertRule.run(input.workspaceId, input.epoch, rule.simulator, rule.code, rule.outcome)
    }
  }

  hasRunningPatientLibraryJob(workspaceId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM scenario_generation_job WHERE workspace_id = ? AND status = 'running'
      UNION ALL
      SELECT 1 FROM patient_persona_job WHERE workspace_id = ? AND status = 'running'
      LIMIT 1
    `).get(workspaceId, workspaceId) !== undefined
  }

  clearPatientLibrary(workspaceId: string, now: string): void {
    this.#database.driver.prepare(`
      UPDATE synthetic_patient_profile SET archived_at = ?
      WHERE workspace_id = ? AND archived_at IS NULL
    `).run(now, workspaceId)
    this.#database.driver.prepare(`
      UPDATE synthetic_case_instance SET status = 'retired', revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND status != 'retired'
    `).run(now, workspaceId)
    this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET status = 'failed', error_code = 'SCENARIO_DATA_RESET',
        error_message = '患者库已清空，生成任务已取消。', started_at = ?, finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND status = 'queued'
    `).run(now, now, now, workspaceId)
    this.#database.driver.prepare(`
      UPDATE patient_persona_job
      SET status = 'failed', error_code = 'SCENARIO_DATA_RESET',
        error_message = '患者库已清空，生成任务已取消。', started_at = ?, finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND status = 'queued'
    `).run(now, now, now, workspaceId)
  }

  findHiddenFactValueJson(
    context: { readonly workspaceId: string; readonly epoch: string },
    factCode: string,
  ): string | undefined {
    const row = z.object({ value_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT value_json FROM scenario_hidden_fact
        WHERE workspace_id = ? AND epoch = ? AND fact_code = ?
      `).get(context.workspaceId, context.epoch, factCode),
    )
    return row?.value_json
  }

  advanceVirtualTimeClock(
    context: { readonly workspaceId: string; readonly epoch: string },
    targetIso: string,
    changed: boolean,
  ): number {
    return z.object({ clock_revision: z.number().int().positive() }).parse(
      this.#database.driver.prepare(`
        UPDATE scenario_epoch_state
        SET virtual_time = ?, clock_revision = clock_revision + ?
        WHERE workspace_id = ? AND epoch = ?
        RETURNING clock_revision
      `).get(targetIso, changed ? 1 : 0, context.workspaceId, context.epoch),
    ).clock_revision
  }
}
