import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLINMESH_MODULE_IDS, type ClinMeshModuleId } from './module-catalog.ts'

const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9-]+\.sql$/

export const MODULE_OWNER_IDS = ['kernel', ...CLINMESH_MODULE_IDS] as const

export type ModuleOwnerId = 'kernel' | ClinMeshModuleId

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
  agent_action_proposal: { owner: 'kernel' },
  audit_head: { owner: 'kernel' },
  audit_log: { owner: 'kernel' },
  clinical_request_context: { owner: 'kernel' },
  command_effect: { owner: 'kernel' },
  command_receipt: { owner: 'kernel' },
  fhir_history: { owner: 'kernel' },
  fhir_resource: { owner: 'kernel' },
  fhir_sp_string: { owner: 'kernel' },
  inbound_dead_letter: { owner: 'kernel' },
  inbound_feed_cursor: { owner: 'kernel' },
  inbound_processed_message: { owner: 'kernel' },
  inbound_status_watermark: { owner: 'kernel' },
  outbox_event: { owner: 'kernel' },
  runtime_metadata: { owner: 'kernel' },
  scenario_epoch_state: { owner: 'kernel' }, // Business Clock 状态表（保留既有表名与列结构）
  scenario_run: { owner: 'kernel' },
  schema_migration: { owner: 'kernel', runtimeCreated: true },
  workspace: { owner: 'kernel' },
  workspace_epoch: { owner: 'kernel' },

  // L1: identity (Better Auth, memberships, practitioner roles, agent capability grants, care team assignments)
  account: { owner: 'identity' },
  agent_capability_grant: { owner: 'identity' },
  agent_client: { owner: 'identity' },
  agent_grant_operation: { owner: 'identity' },
  auth_session_context: { owner: 'identity' },
  care_team_assignment: { owner: 'identity' },
  duty_roster_entry: { owner: 'identity' },
  launch_ticket_jti: { owner: 'identity' },
  patient_channel_consent: { owner: 'identity' },
  patient_channel_session: { owner: 'identity' },
  membership_practitioner_role: { owner: 'identity' },
  practitioner_role_binding: { owner: 'identity' },
  session: { owner: 'identity' },
  user: { owner: 'identity' },
  verification: { owner: 'identity' },
  workspace_actor: { owner: 'identity' },
  workspace_membership: { owner: 'identity' },

  // L1: hospital-catalog (hospital configuration, local service/diagnosis/ward/bed/surgery/material catalogs)
  diagnosis_catalog: { owner: 'hospital-catalog' },
  hospital_concept_mapping: { owner: 'hospital-catalog' },
  hospital_service_catalog: { owner: 'hospital-catalog' },
  inpatient_bed: { owner: 'hospital-catalog' },
  inpatient_surgery_catalog: { owner: 'hospital-catalog' },
  inpatient_surgery_material: { owner: 'hospital-catalog' },
  inpatient_ward: { owner: 'hospital-catalog' },
  laboratory_service_publication_candidate: { owner: 'hospital-catalog' },
  laboratory_service_publication_job: { owner: 'hospital-catalog' },
  outpatient_catalog: { owner: 'hospital-catalog' },

  // L2: diagnostics (ClinicalRequestKernel + lab, functional examination, imaging, pathology, inpatient investigations)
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
  same_visit_report_view: { owner: 'diagnostics' },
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
  no_medication_conclusion_withdrawal: { owner: 'pharmacy' },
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

  // L2: clinical-evidence (clinical fact ledger verification, external report receipts, cross-period finding links, disease packs, local ingestion & identity quarantine)
  clinical_reported_fact: { owner: 'clinical-evidence' },
  visit_fact_snapshot: { owner: 'clinical-evidence' },
  previsit_task: { owner: 'previsit' },
  previsit_task_utterance: { owner: 'previsit' },
  previsit_task_supplement: { owner: 'previsit' },
  clinical_fact_verification: { owner: 'clinical-evidence' },
  clinical_finding_link: { owner: 'clinical-evidence' },
  disease_pack_activation_override: { owner: 'clinical-evidence' },
  disease_pack_exit_state: { owner: 'clinical-evidence' },
  disease_pack_registry_activation: { owner: 'clinical-evidence' },
  ambient_scribe_session: { owner: 'voice' },
  ambient_scribe_segment: { owner: 'voice' },
  patient_pack_binding: { owner: 'clinical-evidence' },
  disease_pack_enablement: { owner: 'clinical-evidence' },
  disease_pack_version: { owner: 'clinical-evidence' },
  disease_pack_stage_audit: { owner: 'clinical-evidence' },
  external_report_receipt: { owner: 'clinical-evidence' },
  patient_document: { owner: 'clinical-evidence' },
  local_ingestion_batch: { owner: 'clinical-evidence' },
  local_ingestion_quarantine: { owner: 'clinical-evidence' },
  local_ingestion_record: { owner: 'clinical-evidence' },

  // L2: cds (clinical scoring, risk assessment, clinical quality gates, guidelines, clinical prompt cards)
  bedside_questionnaire_answers: { owner: 'cds' },
  clinical_prompt_card_dismissal: { owner: 'cds' },
  clinical_prompt_card_snapshot: { owner: 'cds' },
  outpatient_advice_revision: { owner: 'cds' },
  outpatient_advice_run: { owner: 'cds' },
  clinical_prompt_safety_block_audit: { owner: 'cds' },
  clinical_quality_override: { owner: 'cds' },
  clinical_risk_assessment: { owner: 'cds' },
  inpatient_guideline_advice: { owner: 'cds' },

  // L2: outpatient (registration, triage, consultation, structured clinical docs, recommendations, outpatient diagnosis)
  previsit_intake_session: { owner: 'outpatient' },
  clinical_document_draft: { owner: 'outpatient' },
  clinical_document_quality: { owner: 'outpatient' },
  clinical_document_quality_review: { owner: 'outpatient' },
  clinical_document_sign_preview: { owner: 'outpatient' },
  clinical_draft: { owner: 'outpatient' },
  clinical_sign_preview: { owner: 'outpatient' },
  consultation: { owner: 'outpatient' },
  consultation_reply_attempt: { owner: 'outpatient' },
  consultation_reply_intent: { owner: 'outpatient' },
  consultation_turn: { owner: 'outpatient' },
  diagnosis_confirmation: { owner: 'outpatient' },
  diagnosis_entry: { owner: 'outpatient' },
  diagnosis_state: { owner: 'outpatient' },
  doctor_consideration_disposition: { owner: 'outpatient' },
  outpatient_case: { owner: 'outpatient' },
  outpatient_case_responsibility: { owner: 'outpatient' },
  outpatient_case_source: { owner: 'outpatient' },
  registration: { owner: 'outpatient' },
  registration_authority_takeover_log: { owner: 'kernel' },
  registration_number_authority: { owner: 'outpatient' },
  registration_number_counter: { owner: 'outpatient' },
  signed_clinical_document: { owner: 'outpatient' },
  triage_record: { owner: 'outpatient' },

  // L2: inpatient (admission, bed occupancy, transfer, surgery/PCI, discharge, record archive, vitals)
  inpatient_admission: { owner: 'inpatient' },
  inpatient_bed_occupancy: { owner: 'inpatient' },
  inpatient_daily_care_entry: { owner: 'inpatient' },
  inpatient_diagnosis_confirmation: { owner: 'inpatient' },
  inpatient_diagnosis_entry: { owner: 'inpatient' },
  inpatient_discharge_event: { owner: 'inpatient' },
  inpatient_fluid_io_entry: { owner: 'inpatient' },
  inpatient_glucose_reading: { owner: 'inpatient' },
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

  // L3: clinical-proposal (unified clinical changeset, proposal groups, directive receipts)
  clinical_changeset: { owner: 'clinical-proposal' },
  clinical_changeset_group: { owner: 'clinical-proposal' },
  clinical_directive_receipt: { owner: 'clinical-proposal' },
  diagnostic_closure: { owner: 'longitudinal-care' },
  care_plan: { owner: 'longitudinal-care' },
  care_plan_revision: { owner: 'longitudinal-care' },
  care_work_item: { owner: 'longitudinal-care' },
  care_outreach_attempt: { owner: 'longitudinal-care' },
  diagnostic_closure_report_link: { owner: 'longitudinal-care' },

  // L3: case-simulation (scenarios, synthetic patients/cases, truth isolation, personas, simulator snapshots)
  imaging_case_binding: { owner: 'case-simulation' },
  imaging_case_preparation: { owner: 'case-simulation' },
  investigation_result_snapshot: { owner: 'case-simulation' },
  pathology_case_binding: { owner: 'case-simulation' },
  pathology_case_preparation: { owner: 'case-simulation' },
  patient_persona_job: { owner: 'case-simulation' },
  patient_persona_revision: { owner: 'case-simulation' },
  scenario_definition: { owner: 'case-simulation' },
  scenario_generation_job: { owner: 'case-simulation' },
  scenario_hidden_fact: { owner: 'case-simulation' },
  scenario_reveal_policy: { owner: 'case-simulation' },
  scenario_simulator_rule: { owner: 'case-simulation' },
  coronary_handoff: { owner: 'case-simulation' },
  coronary_time_advance: { owner: 'case-simulation' },
  coronary_visit_date: { owner: 'case-simulation' },
  synthetic_case_instance: { owner: 'case-simulation' },
  synthetic_case_materialization: { owner: 'case-simulation' },
  synthetic_case_truth: { owner: 'case-simulation' },
  synthetic_case_visible_history: { owner: 'case-simulation' },
  synthetic_case_visible_resource: { owner: 'case-simulation' },
  synthetic_patient_materialization: { owner: 'case-simulation' },
  synthetic_patient_profile: { owner: 'case-simulation' },
  synthetic_patient_profile_batch: { owner: 'case-simulation' },
  synthetic_patient_profile_revision: { owner: 'case-simulation' },

  // L4: agent-runtime (artifacts, model bindings, usage & task recovery)
  ambient_case_state: { owner: 'agent-runtime' },
  ambient_fact_turn_state: { owner: 'agent-runtime' },
  ambient_trigger_run: { owner: 'agent-runtime' },
  agent_artifact_versions: { owner: 'agent-runtime' },
  agent_artifacts: { owner: 'agent-runtime' },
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
