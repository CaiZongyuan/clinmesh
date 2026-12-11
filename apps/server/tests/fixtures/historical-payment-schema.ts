import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'

const cutoverMigration = '0103_payment-collection-cutover.sql'
const retiredCapturedTables = new Set([
  'payment_transaction', 'payment_allocation', 'payment_tender', 'payment_resolution',
  'refund_preview', 'inpatient_payment_attempt', 'inpatient_payment_resolution',
  'inpatient_settlement_supplement_refund',
  'agent_page_context', 'agent_proposal', 'agent_review_decision', 'agent_tool_call',
  'clinical_document_agent_content', 'consultation_history_addition', 'consultation_history_addition_batch',
  'consultation_recording', 'consultation_recording_batch', 'consultation_recording_candidate_failure',
  'consultation_recording_job', 'consultation_recording_source', 'consultation_recording_verification',
  'doctor_recommendation_execution_continue', 'doctor_recommendation_execution_unit',
  'doctor_recommendation_execution_plan', 'doctor_recommendation_execution', 'doctor_recommendation_state',
])

/** Historical migrations keep their original preservation contract before the explicit cutover. */
export function prePaymentCutoverMigrations(database: ClinMeshDatabase): string {
  const directory = join(dirname(database.driver.name), 'pre-payment-cutover-migrations')
  mkdirSync(directory, { recursive: true })
  for (const file of readdirSync('drizzle').filter(name => /^\d{4}_.+\.sql$/u.test(name) && name < cutoverMigration)) {
    copyFileSync(join('drizzle', file), join(directory, file))
  }
  return directory
}

/** Project current fixtures into old schemas without copying explicitly retired tables. */
export function isRetiredCapturedTable(database: ClinMeshDatabase, table: string): boolean {
  return retiredCapturedTables.has(table)
    && database.driver.prepare("SELECT 1 FROM captured.sqlite_schema WHERE type='table' AND name=?").get(table) === undefined
}
