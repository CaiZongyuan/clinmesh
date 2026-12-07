import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9-]+\.sql$/

export const MODULE_OWNER_IDS = [
  'kernel',
  'identity',
  'hospital-catalog',
  'data-governance',
  'diagnostics',
  'pharmacy',
  'billing',
  'cds',
  'outpatient',
  'inpatient',
  'case-simulation',
  'analytics',
  'clinical-data',
  'retrieval',
  'automation',
  'agent-runtime',
  'voice',
  'applications',
  'compute',
  'research',
] as const

export type ModuleOwnerId = (typeof MODULE_OWNER_IDS)[number]

export interface TableOwnershipEntry {
  readonly owner: ModuleOwnerId
  readonly subModule?: string
  readonly runtimeCreated?: boolean
}

export interface TablePrefixOwnershipEntry {
  readonly prefix: string
  readonly owner: ModuleOwnerId
  readonly subModule?: string
  readonly runtimeCreated: true
}

export interface TableOwnershipCoverageReport {
  readonly ok: boolean
  readonly activeTables: readonly string[]
  readonly runtimeTables: readonly string[]
  readonly unownedTables: readonly string[]
  readonly phantomTables: readonly string[]
}

/**
 * Runtime-created prefix tables (e.g. `pi-durable` creates `pi_*` tables lazily
 * when agent sessions initialize).
 */
export const TABLE_PREFIX_OWNERSHIP: readonly TablePrefixOwnershipEntry[] = [
  {
    prefix: 'pi_',
    owner: 'agent-runtime',
    subModule: 'pi-durable',
    runtimeCreated: true,
  },
] as const

/**
 * Single-owner manifest for every operational SQLite table.
 * Every active table produced by `apps/server/drizzle/*.sql` MUST appear here
 * exactly once, and every non-runtime entry MUST exist in active migrations.
 */
export const TABLE_OWNERSHIP_MANIFEST: Readonly<Record<string, TableOwnershipEntry>> = {
  // L0: kernel (shared foundation, FHIR store, commands, audit, outbox, migrations)
  action_trace: { owner: 'kernel' },
  audit_head: { owner: 'kernel' },
  audit_log: { owner: 'kernel' },
  command_effect: { owner: 'kernel' },
  command_receipt: { owner: 'kernel' },
  fhir_history: { owner: 'kernel' },
  fhir_resource: { owner: 'kernel' },
  fhir_sp_string: { owner: 'kernel' },
  outbox_event: { owner: 'kernel' },
  runtime_metadata: { owner: 'kernel' },
  scenario_run: { owner: 'kernel' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
  workspace: { owner: 'kernel' },
  workspace_epoch: { owner: 'kernel' },

  // L1: identity (Better Auth, memberships, practitioner roles, agent capability grants)
  account: { owner: 'identity' },
  agent_capability_grant: { owner: 'identity' },
  agent_client: { owner: 'identity' },
  agent_grant_operation: { owner: 'identity' },
  auth_session_context: { owner: 'identity' },
  membership_practitioner_role: { owner: 'identity' },
  practitioner_role_binding: { owner: 'identity' },
  session: { owner: 'identity' },
  user: { owner: 'identity' },
  verification: { owner: 'identity' },
  workspace_actor: { owner: 'identity' },
  workspace_membership: { owner: 'identity' },

  // L1: hospital-catalog (hospital configuration, local service/diagnosis/ward/bed/surgery/material catalogs)
  diagnosis_catalog: { owner: 'hospital-catalog' },
  hospital_service_catalog: { owner: 'hospital-catalog' },
  inpatient_bed: { owner: 'hospital-catalog' },
  inpatient_surgery_catalog: { owner: 'hospital-catalog' },
  inpatient_surgery_material: { owner: 'hospital-catalog' },
  inpatient_ward: { owner: 'hospital-catalog' },
  laboratory_service_publication_candidate: { owner: 'hospital-catalog' },
  laboratory_service_publication_job: { owner: 'hospital-catalog' },
  outpatient_catalog: { owner: 'hospital-catalog' },

  // L2: diagnostics (ClinicalRequestKernel + lab, functional examination, imaging, pathology, inpatient investigations)
  clinical_request_context: { owner: 'diagnostics' },
  examination_report_content: { owner: 'diagnostics' },
  examination_request_detail: { owner: 'diagnostics' },
  examination_request_state: { owner: 'diagnostics' },
  imaging_report_content: { owner: 'diagnostics' },
  imaging_request_detail: { owner: 'diagnostics' },
  imaging_request_state: { owner: 'diagnostics' },
  imaging_study: { owner: 'diagnostics' },
  inpatient_angiography_report: { owner: 'diagnostics' },
  inpatient_investigation: { owner: 'diagnostics' },
  inpatient_postoperative_investigation: { owner: 'diagnostics' },
  laboratory_report_acknowledgement: { owner: 'diagnostics' },
  laboratory_report_revision: { owner: 'diagnostics' },
  laboratory_request: { owner: 'diagnostics' },
  laboratory_request_state: { owner: 'diagnostics' },
  pathology_report_content: { owner: 'diagnostics' },
  pathology_request_detail: { owner: 'diagnostics' },
  pathology_request_state: { owner: 'diagnostics' },
  pathology_study: { owner: 'diagnostics' },

  // L2: pharmacy (prescriptions, inpatient orders/verification/execution/dispensing, drug inventory)
  dispense: { owner: 'pharmacy' },
  inpatient_dispense: { owner: 'pharmacy' },
  inpatient_execution: { owner: 'pharmacy' },
  inpatient_order: { owner: 'pharmacy' },
  inpatient_order_verification: { owner: 'pharmacy' },
  inpatient_postoperative_order: { owner: 'pharmacy' },
  inpatient_surgery_medication: { owner: 'pharmacy' },
  inventory_lot: { owner: 'pharmacy' },
  inventory_movement: { owner: 'pharmacy' },
  no_medication_conclusion: { owner: 'pharmacy' },
  prescription: { owner: 'pharmacy' },
  prescription_authorship: { owner: 'pharmacy' },
  prescription_draft_state: { owner: 'pharmacy' },
  prescription_item: { owner: 'pharmacy' },
  prescription_review: { owner: 'pharmacy' },
  prescription_withdrawal: { owner: 'pharmacy' },

  // L2: billing (shared payments, refunds, insurance, inpatient settlement/material estimates, plus drg-cn sub-capability)
  charge_record: { owner: 'billing' },
  collection_resolution: { owner: 'billing' },
  collection_tender: { owner: 'billing' },
  collection_transaction: { owner: 'billing' },
  financial_charge_adjustment: { owner: 'billing' },
  inpatient_charge: { owner: 'billing' },
  inpatient_collection_supplement_refund: { owner: 'billing' },
  inpatient_deposit: { owner: 'billing' },
  inpatient_drg_agent_analysis: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_agent_plan: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_explanation: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_followup: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_payer_review: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_review: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_review_action: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_review_revision: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_drg_review_todo: { owner: 'billing', subModule: 'drg-cn' },
  inpatient_financial_adjustment: { owner: 'billing' },
  inpatient_financial_refund_preview: { owner: 'billing' },
  inpatient_insurance_adjustment: { owner: 'billing' },
  inpatient_insurance_adjustment_preview: { owner: 'billing' },
  inpatient_material_estimate: { owner: 'billing' },
  inpatient_material_plan_confirmation: { owner: 'billing' },
  inpatient_material_reservation: { owner: 'billing' },
  inpatient_payment_allocation: { owner: 'billing' },
  inpatient_payment_preview: { owner: 'billing' },
  inpatient_refund_preview: { owner: 'billing' },
  inpatient_settlement: { owner: 'billing' },
  inpatient_settlement_transaction: { owner: 'billing' },
  insurance_event: { owner: 'billing' },
  insurance_preview: { owner: 'billing' },
  multi_charge_payment_preview: { owner: 'billing' },
  outpatient_investigation_billing: { owner: 'billing' },
  outpatient_payment_allocation: { owner: 'billing' },
  outpatient_refund_preview: { owner: 'billing' },
  payment_preview: { owner: 'billing' },
  refund_resolution: { owner: 'billing' },
  refund_tender: { owner: 'billing' },
  refund_transaction: { owner: 'billing' },

  // L2: cds (clinical scoring, risk assessment, clinical quality gates, guidelines)
  bedside_questionnaire_answers: { owner: 'cds' },
  clinical_quality_override: { owner: 'cds' },
  clinical_risk_assessment: { owner: 'cds' },
  inpatient_guideline_advice: { owner: 'cds' },

  // L2: outpatient (registration, triage, consultation, structured clinical docs, recommendations, outpatient diagnosis)
  clinical_document_agent_content: { owner: 'outpatient' },
  clinical_document_draft: { owner: 'outpatient' },
  clinical_document_quality: { owner: 'outpatient' },
  clinical_document_quality_review: { owner: 'outpatient' },
  clinical_document_sign_preview: { owner: 'outpatient' },
  clinical_draft: { owner: 'outpatient' },
  clinical_sign_preview: { owner: 'outpatient' },
  consultation: { owner: 'outpatient' },
  consultation_history_addition: { owner: 'outpatient' },
  consultation_history_addition_batch: { owner: 'outpatient' },
  consultation_recording: { owner: 'outpatient' },
  consultation_recording_batch: { owner: 'outpatient' },
  consultation_recording_candidate_failure: { owner: 'outpatient' },
  consultation_recording_job: { owner: 'outpatient' },
  consultation_recording_source: { owner: 'outpatient' },
  consultation_recording_verification: { owner: 'outpatient' },
  consultation_reply_attempt: { owner: 'outpatient' },
  consultation_reply_intent: { owner: 'outpatient' },
  consultation_turn: { owner: 'outpatient' },
  diagnosis_confirmation: { owner: 'outpatient' },
  diagnosis_entry: { owner: 'outpatient' },
  diagnosis_state: { owner: 'outpatient' },
  doctor_consideration_disposition: { owner: 'outpatient' },
  doctor_recommendation_execution: { owner: 'outpatient' },
  doctor_recommendation_execution_continue: { owner: 'outpatient' },
  doctor_recommendation_execution_plan: { owner: 'outpatient' },
  doctor_recommendation_execution_unit: { owner: 'outpatient' },
  doctor_recommendation_state: { owner: 'outpatient' },
  outpatient_case: { owner: 'outpatient' },
  outpatient_case_responsibility: { owner: 'outpatient' },
  outpatient_case_source: { owner: 'outpatient' },
  registration: { owner: 'outpatient' },
  registration_number_authority: { owner: 'outpatient' },
  registration_number_counter: { owner: 'outpatient' },
  signed_clinical_document: { owner: 'outpatient' },
  triage_record: { owner: 'outpatient' },

  // L2: inpatient (admission, bed occupancy, transfer, surgery/PCI, discharge, record archive, vitals)
  inpatient_admission: { owner: 'inpatient' },
  inpatient_bed_occupancy: { owner: 'inpatient' },
  inpatient_diagnosis_confirmation: { owner: 'inpatient' },
  inpatient_diagnosis_entry: { owner: 'inpatient' },
  inpatient_discharge_event: { owner: 'inpatient' },
  inpatient_pci_selection: { owner: 'inpatient' },
  inpatient_pci_selection_draft: { owner: 'inpatient' },
  inpatient_record_archive: { owner: 'inpatient' },
  inpatient_record_number: { owner: 'inpatient' },
  inpatient_record_review: { owner: 'inpatient' },
  inpatient_record_revision: { owner: 'inpatient' },
  inpatient_referral: { owner: 'inpatient' },
  inpatient_surgery_execution: { owner: 'inpatient' },
  inpatient_surgery_material_correction: { owner: 'inpatient' },
  inpatient_surgery_material_record: { owner: 'inpatient' },
  inpatient_surgery_request: { owner: 'inpatient' },
  inpatient_transfer: { owner: 'inpatient' },
  inpatient_vital_signs: { owner: 'inpatient' },

  // L3: case-simulation (scenarios, synthetic patients/cases, truth isolation, personas, simulator snapshots, DSAP packs/ledgers/prompts)
  clinical_fact_verification: { owner: 'case-simulation' },
  clinical_prompt_card_dismissal: { owner: 'case-simulation' },
  clinical_prompt_card_snapshot: { owner: 'case-simulation' },
  clinical_prompt_safety_block_audit: { owner: 'case-simulation' },
  disease_pack_activation_override: { owner: 'case-simulation' },
  disease_pack_exit_state: { owner: 'case-simulation' },
  disease_pack_registry_activation: { owner: 'case-simulation' },
  disease_pack_stage_audit: { owner: 'case-simulation' },
  imaging_case_binding: { owner: 'case-simulation' },
  imaging_case_preparation: { owner: 'case-simulation' },
  investigation_result_snapshot: { owner: 'case-simulation' },
  local_ingestion_batch: { owner: 'case-simulation' },
  local_ingestion_quarantine: { owner: 'case-simulation' },
  local_ingestion_record: { owner: 'case-simulation' },
  pathology_case_binding: { owner: 'case-simulation' },
  pathology_case_preparation: { owner: 'case-simulation' },
  patient_persona_job: { owner: 'case-simulation' },
  patient_persona_revision: { owner: 'case-simulation' },
  scenario_definition: { owner: 'case-simulation' },
  scenario_epoch_state: { owner: 'case-simulation' },
  scenario_generation_job: { owner: 'case-simulation' },
  scenario_hidden_fact: { owner: 'case-simulation' },
  scenario_reveal_policy: { owner: 'case-simulation' },
  scenario_simulator_rule: { owner: 'case-simulation' },
  synthetic_case_instance: { owner: 'case-simulation' },
  synthetic_case_materialization: { owner: 'case-simulation' },
  synthetic_case_truth: { owner: 'case-simulation' },
  synthetic_case_visible_history: { owner: 'case-simulation' },
  synthetic_case_visible_resource: { owner: 'case-simulation' },
  synthetic_patient_materialization: { owner: 'case-simulation' },
  synthetic_patient_profile: { owner: 'case-simulation' },
  synthetic_patient_profile_batch: { owner: 'case-simulation' },
  synthetic_patient_profile_revision: { owner: 'case-simulation' },
  virtual_patient_case: { owner: 'case-simulation' },
  clinical_benchmark_run: { owner: 'case-simulation' },
  clinical_benchmark_arm_result: { owner: 'case-simulation' },
  skill_regression_patch: { owner: 'case-simulation' },

  // L3: clinical-data (Patient Record Snapshot v1 & Collaboration Trajectory v1 projections)
  clinical_export_snapshot: { owner: 'clinical-data' },
  staged_draft_edit_diff: { owner: 'clinical-data' },

  // L3: retrieval (Unified search source settings, normalized retrieval items & shared Radar sources)
  retrieval_item_record: { owner: 'retrieval' },
  retrieval_provider_setting: { owner: 'retrieval' },
  retrieval_source: { owner: 'retrieval' },

  // L3: automation (Durable schedules, idempotent runs, coordinated tasks, per-actor inbox & webhooks)
  automation_inbox_item: { owner: 'automation' },
  automation_notification_delivery: { owner: 'automation' },
  automation_schedule: { owner: 'automation' },
  automation_schedule_run: { owner: 'automation' },
  automation_task: { owner: 'automation' },
  automation_webhook_channel: { owner: 'automation' },

  // L4: agent-runtime (artifacts, agent workflow proposals/calls, model bindings, usage & task recovery)
  agent_artifact_versions: { owner: 'agent-runtime' },
  agent_artifacts: { owner: 'agent-runtime' },
  agent_page_context: { owner: 'agent-runtime' },
  agent_proposal: { owner: 'agent-runtime' },
  agent_review_decision: { owner: 'agent-runtime' },
  agent_tool_call: { owner: 'agent-runtime' },
  ai_model_binding: { owner: 'agent-runtime' },
  model_host_wait: { owner: 'agent-runtime' },
  model_reply_wait: { owner: 'agent-runtime' },
  model_task_step: { owner: 'agent-runtime' },
  model_task_wait: { owner: 'agent-runtime' },
  model_usage_attempt: { owner: 'agent-runtime' },
  model_usage_control: { owner: 'agent-runtime' },
  model_usage_control_rejection: { owner: 'agent-runtime' },
  model_usage_correction_audit: { owner: 'agent-runtime' },
  model_usage_daily: { owner: 'agent-runtime' },
  model_usage_dimension: { owner: 'agent-runtime' },
  model_usage_dimension_reservation: { owner: 'agent-runtime' },
  model_usage_request_reservation: { owner: 'agent-runtime' },
  model_usage_retention: { owner: 'agent-runtime' },

  // L4: applications (Agent-native Clinical Application Platform: workspace-scoped manifests, versions & non-PHI telemetry)
  app_definition: { owner: 'applications' },
  app_telemetry_event: { owner: 'applications' },
  app_version: { owner: 'applications' },

  // L4: compute (Unified Compute Job Runtime: workspace-scoped jobs, attempts, leases & provider trust config)
  compute_job: { owner: 'compute' },
  compute_job_attempt: { owner: 'compute' },
  compute_job_lease: { owner: 'compute' },
  compute_provider_config: { owner: 'compute' },

  // L4: research (Research & Guideline Intelligence: workspace-scoped literature, topics, PICO evidence & LLM Wiki)
  research_actor_feed_item: { owner: 'research' },
  research_digest: { owner: 'research' },
  research_evidence_record: { owner: 'research' },
  research_experiment: { owner: 'research' },
  research_model_registry: { owner: 'research' },
  research_paper: { owner: 'research' },
  research_paper_collection: { owner: 'research' },
  research_project: { owner: 'research' },
  research_source_config: { owner: 'research' },
  research_subscription: { owner: 'research' },
  research_topic: { owner: 'research' },
  research_wiki_page: { owner: 'research' },
} as const

export function getTableOwnership(tableName: string): TableOwnershipEntry | undefined {
  const normalized = tableName.trim().toLowerCase()
  if (normalized.length === 0) return undefined
  const direct = TABLE_OWNERSHIP_MANIFEST[normalized]
  if (direct !== undefined) return direct
  for (const rule of TABLE_PREFIX_OWNERSHIP) {
    if (normalized.startsWith(rule.prefix)) {
      return {
        owner: rule.owner,
        ...(rule.subModule === undefined ? {} : { subModule: rule.subModule }),
        runtimeCreated: rule.runtimeCreated,
      }
    }
  }
  return undefined
}

export function getTableOwner(tableName: string): ModuleOwnerId | undefined {
  return getTableOwnership(tableName)?.owner
}

export function getTablesByOwner(
  owner: ModuleOwnerId,
  options: { subModule?: string; includeRuntimeCreated?: boolean } = {},
): string[] {
  const includeRuntimeCreated = options.includeRuntimeCreated ?? true
  return Object.entries(TABLE_OWNERSHIP_MANIFEST)
    .filter(([, entry]) => {
      if (entry.owner !== owner) return false
      if (!includeRuntimeCreated && entry.runtimeCreated === true) return false
      if (options.subModule !== undefined && entry.subModule !== options.subModule) return false
      return true
    })
    .map(([tableName]) => tableName)
    .toSorted()
}

function defaultDrizzleDirectory(): string {
  const moduleDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../drizzle')
  if (existsSync(moduleDirectory)) return moduleDirectory
  const packageDirectory = resolve(process.cwd(), 'drizzle')
  if (existsSync(packageDirectory)) return packageDirectory
  return resolve(process.cwd(), 'apps/server/drizzle')
}

/**
 * Splits a SQL script into individual statements while ignoring `--` line comments,
 * `/* ... *\/` block comments, and semicolons inside single-quoted string literals
 * or double-quoted / backtick identifiers.
 */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  let i = 0
  const length = sql.length

  while (i < length) {
    const ch = sql[i]
    const next = sql[i + 1]

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2
      while (i < length && sql[i] !== '\n') i += 1
      current += ' '
      continue
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2
      while (i < length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      i += 2
      current += ' '
      continue
    }

    // Quoted SQL string literal ('...') or quoted identifier ("..." / `...`), handling doubled escapes
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      current += ch
      i += 1
      while (i < length) {
        const inner = sql[i]
        current += inner ?? ''
        i += 1
        if (inner === quote) {
          if (sql[i] === quote) {
            current += quote
            i += 1
          } else {
            break
          }
        }
      }
      continue
    }

    if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push(trimmed)
      current = ''
      i += 1
      continue
    }

    current += ch ?? ''
    i += 1
  }

  const trailing = current.trim()
  if (trailing.length > 0) statements.push(trailing)
  return statements
}

const UNCAPTURED_IDENT = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)'
const CAPTURED_IDENT = '(?:"([^"]+)"|`([^`]+)`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_]*))'
const QUALIFIED_IDENT_PATTERN = `(?:${UNCAPTURED_IDENT}\\s*\\.\\s*)?${CAPTURED_IDENT}`

const CREATE_TABLE_REGEX = new RegExp(
  `^CREATE\\s+(?:(TEMP|TEMPORARY)\\s+|VIRTUAL\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_IDENT_PATTERN}`,
  'i',
)
const DROP_TABLE_REGEX = new RegExp(
  `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_IDENT_PATTERN}`,
  'i',
)
const RENAME_TABLE_REGEX = new RegExp(
  `^ALTER\\s+TABLE\\s+${QUALIFIED_IDENT_PATTERN}\\s+RENAME\\s+TO\\s+${CAPTURED_IDENT}`,
  'i',
)

function extractTableName(match: RegExpExecArray, offset: number): string {
  const name = match[offset] ?? match[offset + 1] ?? match[offset + 2] ?? match[offset + 3]
  if (name === undefined) {
    throw new Error(`Failed to extract SQL table identifier from statement: ${match[0]}`)
  }
  return name.toLowerCase()
}

/**
 * Parses all migration files in `drizzleDir` (matching `^\d{4}_[a-z0-9-]+\.sql$`)
 * in chronological order, replaying `CREATE TABLE`, `DROP TABLE`, and
 * `ALTER TABLE ... RENAME TO ...` to return the sorted list of active tables.
 */
export function parseActiveMigrationTables(drizzleDir = defaultDrizzleDirectory()): string[] {
  const migrationFiles = readdirSync(drizzleDir)
    .filter(file => MIGRATION_FILE_PATTERN.test(file))
    .toSorted()

  const activeTables = new Set<string>()

  for (const file of migrationFiles) {
    const rawSql = readFileSync(resolve(drizzleDir, file), 'utf8')
    for (const statement of splitSqlStatements(rawSql)) {
      const createMatch = CREATE_TABLE_REGEX.exec(statement)
      if (createMatch !== null) {
        if (createMatch[1] === undefined) {
          activeTables.add(extractTableName(createMatch, 2))
        }
        continue
      }

      const dropMatch = DROP_TABLE_REGEX.exec(statement)
      if (dropMatch !== null) {
        activeTables.delete(extractTableName(dropMatch, 1))
        continue
      }

      const renameMatch = RENAME_TABLE_REGEX.exec(statement)
      if (renameMatch !== null) {
        const oldName = extractTableName(renameMatch, 1)
        const newName = extractTableName(renameMatch, 5)
        activeTables.delete(oldName)
        activeTables.add(newName)
      }
    }
  }

  return [...activeTables].toSorted()
}

export function verifyTableOwnershipCoverage(
  drizzleDir = defaultDrizzleDirectory(),
): TableOwnershipCoverageReport {
  const activeTables = parseActiveMigrationTables(drizzleDir)
  const activeSet = new Set(activeTables)

  const runtimeTables: string[] = []
  const phantomTables: string[] = []

  for (const [tableName, entry] of Object.entries(TABLE_OWNERSHIP_MANIFEST)) {
    if (entry.runtimeCreated === true) {
      runtimeTables.push(tableName)
      continue
    }
    if (!activeSet.has(tableName)) {
      phantomTables.push(tableName)
    }
  }

  const unownedTables = activeTables.filter(tableName => getTableOwnership(tableName) === undefined)

  return {
    ok: unownedTables.length === 0 && phantomTables.length === 0,
    activeTables,
    runtimeTables: runtimeTables.toSorted(),
    unownedTables,
    phantomTables: phantomTables.toSorted(),
  }
}
