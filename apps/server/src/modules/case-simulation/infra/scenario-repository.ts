import { scenarioHandoffsSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const scenarioDefinitionRowSchema = z.object({
  clinical_review_json: z.string().nullable(),
  kind: z.enum(['candidate', 'density', 'golden']),
  scenario_id: z.string().min(1),
  schema_version: z.string().min(1),
  version: z.string().min(1),
}).strict()

export interface ScenarioDefinitionRecord {
  readonly clinicalReviewJson: string | null
  readonly kind: 'candidate' | 'density' | 'golden'
  readonly scenarioId: string
  readonly schemaVersion: string
  readonly version: string
}

export type ScenarioDefinitionSeedRow = ScenarioDefinitionRecord

/**
 * Infrastructure SQLite repository strictly scoped to `case-simulation`-owned
 * scenario lifecycle & reset tables:
 * `scenario_definition`, `scenario_hidden_fact`, `scenario_reveal_policy`,
 * `scenario_simulator_rule`, `scenario_generation_job`, `patient_persona_job`,
 * `synthetic_patient_profile`, `synthetic_case_instance`.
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

  findDefinition(scenarioId: string): ScenarioDefinitionRecord | undefined {
    const rawRow = this.#database.driver.prepare(`
      SELECT scenario_id, version, kind, schema_version, clinical_review_json
      FROM scenario_definition
      WHERE scenario_id = ?
    `).get(scenarioId)
    if (rawRow === undefined) return undefined
    const row = scenarioDefinitionRowSchema.parse(rawRow)
    return {
      clinicalReviewJson: row.clinical_review_json,
      kind: row.kind,
      scenarioId: row.scenario_id,
      schemaVersion: row.schema_version,
      version: row.version,
    }
  }

  seedEpochScenarioRows(input: {
    readonly workspaceId: string
    readonly epoch: string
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

  handoffs(workspaceId: string, epoch: string, scenarioRunId: string) {
    const rows = this.#database.driver.prepare(`
      SELECT stage, COUNT(*) AS count FROM coronary_handoff
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=?
      GROUP BY stage ORDER BY stage
    `).all(workspaceId, epoch, scenarioRunId)
    return scenarioHandoffsSchema.parse(rows)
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

  findPaymentSimulatorRuleOutcome(
    context: { readonly workspaceId: string; readonly epoch: string },
    ruleCode: string,
  ): 'success' | 'declined' | 'ambiguous' | undefined {
    const row = z.object({ outcome: z.enum(['success', 'declined', 'ambiguous']) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT outcome FROM scenario_simulator_rule
        WHERE workspace_id = ? AND epoch = ? AND simulator = 'payment' AND rule_code = ?
      `).get(context.workspaceId, context.epoch, ruleCode),
    )
    return row?.outcome
  }
}
