import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { persona, StubSyntheaProvider, startConsultationCase, signIn } from './fixtures/consultation.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  scenarioGenerationRequestSchema,
  syntheaCnLocalizationProvenanceSchema,
  syntheaTranslationWarningSchema,
} from '@clinmesh/contracts/scenario'
import { runDatabaseCli } from '../src/database-cli.ts'
import { canonicalJsonHash } from '../src/kernel/index.ts'
import { createSyntheticPatientProfiles } from '../src/modules/case-simulation/index.ts'
import { provisionWorkspaceDiagnosticSystemActors } from '../src/modules/identity/index.ts'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  rebuildDatabaseIndexes,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { SyntheticPatientProfileRepository } from '../src/infrastructure/sqlite/synthetic-patient-profile-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

function candidateDependency(
  datasetId: 'geography-cn' | 'names-cn' | 'population-cn',
  version: string,
  hashCharacter: string,
) {
  return {
    canonicalSha256: hashCharacter.repeat(64),
    datasetId,
    releaseId: `${datasetId}@${version}`,
    sqliteSha256: hashCharacter.repeat(64),
  }
}

const profileRequest = scenarioGenerationRequestSchema.parse({
  moduleMode: 'filter',
  modules: ['fever'],
  name: 'Profile fixture',
  population: { age: { maximum: 50, minimum: 30 }, count: 1, gender: 'any' },
  providerId: 'synthea',
  seeds: { clinical: 7331, population: 4242 },
  timeRange: { end: '2026-08-01', start: '2016-08-01' },
  timeZone: 'Asia/Shanghai',
})
const translationWarning = syntheaTranslationWarningSchema.parse({
  code: 'TRANSLATION_GAP',
  gapCount: 1,
  gaps: [{
    code: 'missing-code',
    path: 'code.coding[0]',
    resourceId: 'observation-1',
    resourceType: 'Observation',
    sourceDisplay: 'Untranslated display',
    system: 'http://loinc.org',
    version: null,
  }],
  message: 'The Synthea Bundle contains untranslated clinical displays',
  truncated: false,
})

function profileBundle() {
  return {
    entry: [{
      fullUrl: 'urn:uuid:patient-profile',
      resource: {
        address: [{
          city: '渭南市',
          country: 'CN',
          line: ['陕西省渭南市合成路178号'],
          postalCode: '715300',
          state: '陕西省',
          use: 'home',
        }],
        birthDate: '1980-01-01',
        gender: 'female',
        id: 'patient-profile',
        identifier: [{
          system: 'https://github.com/synthetichealth/synthea',
          value: 'patient-profile',
        }, {
          system: 'urn:cn-health-data:synthetic-person',
          value: 'urn:uuid:13b0d528-f28a-5bef-a5ad-1a3bdb700d9a',
        }, {
          system: 'urn:cn-health-data:synthetic-mrn',
          value: 'CNH4E13CCB7CC71',
        }, {
          extension: [{ url: 'urn:cn-health-data:synthetic', valueBoolean: true }],
          system: 'urn:cn-health-data:simulated-resident-id',
          value: '990000198001010637',
        }],
        name: [{ family: '杨', given: ['秀珍'], text: '杨秀珍', use: 'official' }],
        resourceType: 'Patient',
        telecom: [{ system: 'phone', use: 'home', value: '10093284819' }, {
          system: 'email',
          use: 'home',
          value: 'cnh4e13ccb7cc71@example.test',
        }],
      },
    }],
    resourceType: 'Bundle' as const,
    type: 'collection' as const,
  }
}

function createProfile(input: {
  batchId: string
  createdAt: string
  localization?: ReturnType<typeof syntheaCnLocalizationProvenanceSchema.parse>
  translationWarning?: ReturnType<typeof syntheaTranslationWarningSchema.parse>
  workspaceId: string
}) {
  const baseBundle = profileBundle()
  const raw = input.localization === undefined
    ? baseBundle
    : {
        ...baseBundle,
        meta: {
          tag: [{
            code: input.localization.profileId,
            display: input.localization.profileContentHash,
            system: 'urn:cn-health-data:synthea-profile',
          }, {
            code: input.localization.clinicalDisplay.projectionId,
            display: input.localization.clinicalDisplay.catalogSha256,
            system: 'urn:cn-health-data:synthea-translation',
          }],
        },
      }
  return createSyntheticPatientProfiles({
    batchId: input.batchId,
    batchName: profileRequest.name,
    createdAt: input.createdAt,
    request: profileRequest,
    sources: [{
      format: 'fhir-r4-bundle',
      hash: canonicalJsonHash(raw),
      ...(input.localization === undefined ? {} : { localization: input.localization }),
      patientId: 'synthea-patient-patient-profile',
      raw,
      ...(input.translationWarning === undefined
        ? {}
        : { translationWarning: input.translationWarning }),
    }],
    workspaceId: input.workspaceId,
  })[0]!
}

describe('SQLite lifecycle', () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  })

  it('opens a configured file with the required safety settings and stable migrations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-sqlite-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')

    const first = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    const firstMigration = applyMigrations(first)

    expect(first.diagnostics()).toEqual({
      busyTimeoutMs: 5_000,
      foreignKeys: true,
      integrity: 'ok',
      journalMode: 'wal',
      schemaVersion: expectedSchemaVersion(),
    })
    expect(firstMigration).toEqual({
      applied: [
        '0000_foundation.sql',
        '0001_identity.sql',
        '0002_scenario.sql',
        '0003_outpatient-workflow.sql',
        '0004_clinical-signing.sql',
        '0005_partial-dispensing.sql',
        '0006_queue-pagination.sql',
        '0007_prescription-review.sql',
        '0008_virtual-patient-intake.sql',
        '0009_consultation-record.sql',
        '0010_consultation-question-backfill.sql',
        '0011_structured-clinical-document.sql',
        '0012_structured-clinical-document-preview-binding.sql',
        '0013_laboratory-request-lifecycle.sql',
        '0014_laboratory-report.sql',
        '0015_laboratory-report-acknowledgement.sql',
        '0016_laboratory-report-revision.sql',
        '0017_diagnosis-draft.sql',
        '0018_prescription-conclusion.sql',
        '0019_outpatient-case-responsibility.sql',
        '0020_scenario-dataset.sql',
        '0021_scenario-generation-job.sql',
        '0022_laboratory-request-repeat.sql',
        '0023_consultation-second-ask.sql',
        '0024_synthetic-patient-profile.sql',
        '0025_reference-data-provenance.sql',
        '0026_profile-mapping-provenance.sql',
        '0027_service-catalog-search.sql',
        '0028_synthea-localization-provenance.sql',
        '0029_synthetic-case.sql',
        '0030_diagnosis-reference-snapshot.sql',
        '0031_prescription-reference-snapshot.sql',
        '0032_laboratory-reference-snapshot.sql',
        '0033_patient-brief.sql',
        '0034_synthetic-case-materialization.sql',
        '0035_investigation-result-snapshot.sql',
        '0036_laboratory-service-publication.sql',
        '0036_retire-scenario-dataset.sql',
        '0037_laboratory-service-snapshot.sql',
        '0037_synthea-translation-warning.sql',
        '0038_diagnosis-confirmation-revision.sql',
        '0038_investigation-evidence-snapshot.sql',
        '0039_agent-capability-grant.sql',
        '0040_synthetic-case-consultation.sql',
        '0041_workspace-actor.sql',
        '0042_command-receipt-role.sql',
        '0043_dsh-agent-integration.sql',
        '0043_investigation-generation-provenance.sql',
        '0044_synthetic-patient-archive.sql',
        '0045_patient-persona.sql',
        '0046_consultation-turn.sql',
        '0047_clinical-request-kind.sql',
        '0048_imaging-case-preparation.sql',
        '0049_imaging-request.sql',
        '0050_scenario-generation-job-warning.sql',
        '0051_pathology-case-preparation.sql',
        '0052_pathology-request.sql',
        '0053_ai-model-binding.sql',
        '0054_consultation-recording.sql',
        '0055_consultation-history-ownership.sql',
        '0056_consultation-recording-control.sql',
        '0057_consultation-history-review.sql',
        '0058_consultation-sign-review.sql',
        '0059_consultation-history-summary.sql',
        '0060_doctor-recommendations.sql',
        '0060_z-recording-branch-staging.sql',
        '0061_clinical-document-history-fields.sql',
        '0061_consultation-recording-sources.sql',
        '0062_consultation-direct-recording.sql',
        '0063_integrated-document-recording.sql',
        '0064_clinical-document-quality.sql',
        '0064_incremental-recording.sql',
        '0065_incremental-recording-context.sql',
        '0066_recording-quality-consolidation.sql',
        '0067_dialogue-reply-attempts.sql',
        '0068_doctor-recommendation-execution.sql',
        '0069_inpatient-admission.sql',
        '0069_registration-numbering.sql',
        '0070_doctor-recommendation-consolidation-stage.sql',
        '0070_inpatient-orders.sql',
        '0071_inpatient-investigations-transfer.sql',
        '0071_model-usage.sql',
        '0071_payment-installments.sql',
        '0072_inpatient-surgery.sql',
        '0072_model-usage-control.sql',
        '0072_payment-history-pagination.sql',
        '0073_inpatient-discharge.sql',
        '0073_model-task-recovery.sql',
        '0074_host-model-waiting.sql',
        '0074_inpatient-record.sql',
        '0075_model-usage-dimensions.sql',
        '0075_payment-refunds.sql',
        '0075_refund-tenders.sql',
        '0076_inpatient-payments.sql',
        '0076_model-usage-retention.sql',
        '0077_inpatient-financial-adjustments.sql',
        '0077_model-usage-token-breakdown.sql',
        '0078_inpatient-material-reservation.sql',
        '0078_model-task-invalid-code.sql',
        '0079_doctor-consideration-disposition.sql',
        '0080_inpatient-record-archive-drg.sql',
        '0081_inpatient-drg-payer-review.sql',
        '0082_practitioner-role-medical-insurance.sql',
        '0090_insurance-benefits.sql',
        '0091_inpatient-insurance-adjustments.sql',
        '0092_authored-case-source.sql',
        '0092_outpatient-investigation-billing.sql',
        '0093_outpatient-investigation-draft-price.sql',
        '0093_synthetic-inpatient-case-materialization.sql',
        '0094_authored-exact-investigation.sql',
        '0095_inpatient-pci-selection.sql',
        '0096_inpatient-drg-followup.sql',
        '0097_model-usage-task-dimensions.sql',
        '0098_inpatient-drg-agent.sql',
        '0099_inpatient-surgery-material-events.sql', '0100_inpatient-drg-review.sql', '0101_inpatient-material-estimate.sql', '0101_shared-payment-collection.sql', '0102_inpatient-payment-collection.sql', '0102_surgery-reservation-completion-policy.sql', '0103_payment-collection-cutover.sql', '0104_inpatient-drg-explanation.sql', '0105_inpatient-material-plan.sql', '0106_inpatient-angiography.sql', '0107_inpatient-independent-review.sql', '0108_inpatient-guideline-advice.sql', '0109_postoperative-material-addendum.sql', '0109_reproductive-history.sql', '0110_multi-charge-payment-preview.sql', '0111_multi-charge-payment-collection.sql', '0112_medication-frequency.sql', '0113_functional-examination.sql', '0114_outpatient-follow-up-source.sql', '0115_clinical-risk-vitals.sql', '0116_guideline-topic-advice.sql', '0117_clinical-quality-override.sql', '0118_item-insurance-coverage.sql', '0119_medication-route.sql', '0120_surgery-notice-and-consent.sql', '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
      ],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(first.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('scenario_dataset', 'scenario_package')
    `).all()).toEqual([])
    expect(first.driver.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
        'payment_transaction', 'payment_allocation', 'payment_tender', 'payment_resolution',
        'refund_preview', 'inpatient_payment_attempt', 'inpatient_payment_resolution',
        'inpatient_settlement_supplement_refund'
      )
    `).all()).toEqual([])
    expect(first.driver.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
        'agent_page_context', 'agent_tool_call', 'agent_proposal', 'agent_review_decision'
      )
    `).all()).toEqual([])
    expect((first.driver.prepare('PRAGMA table_info(synthetic_patient_profile)').all() as Array<{
      name: string
    }>).map(column => column.name)).toEqual(expect.arrayContaining([
      'demographics_json',
      'generation_json',
      'raw_source_json',
    ]))
    first.close()

    const reopened = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    expect(applyMigrations(reopened)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
    expect(reopened.diagnostics().schemaVersion).toBe(expectedSchemaVersion())
    reopened.close()
  })

  it('backfills the Acting Practitioner Role when upgrading persisted Command receipts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-receipt-role-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const previousMigrationDirectory = join(directory, 'previous-migrations')
    await mkdir(previousMigrationDirectory)
    const migrationFiles = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_.+\.sql$/.test(file) && file < '0042_command-receipt-role.sql')
    await Promise.all(migrationFiles.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(previousMigrationDirectory, file),
    )))
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath })
    expect(applyMigrations(database, previousMigrationDirectory).schemaVersion).toBe(45)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-command-receipt-role',
      scenarioId: 'scenario-command-receipt-role',
      scenarioRunId: 'run-command-receipt-role',
      workspaceId: 'workspace-command-receipt-role',
      workspaceName: 'Command receipt role migration',
    })
    const receiptAuditHash = canonicalJsonHash({
      actorId: 'actor-command-receipt-role', auditId: 'audit-command-receipt-role', operation: 'patient.create',
      practitionerId: 'practitioner-command-receipt-role', practitionerRoleId: 'practitioner-role-outpatient-doctor',
      previousHash: '0'.repeat(64), requestHash: '2'.repeat(64), roleCode: 'outpatient-doctor',
      sequence: 1, timestamp: '2026-08-31T00:00:00.000Z',
    })
    database.driver.prepare(`
      INSERT INTO audit_log (
        workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
        real_timestamp, actor_id, practitioner_id, practitioner_role_id,
        role_code, scenario_run_id, operation, outcome, request_hash
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', ?)
    `).run(
      'workspace-command-receipt-role',
      'epoch-command-receipt-role',
      'audit-command-receipt-role',
      '0'.repeat(64),
      receiptAuditHash,
      '2026-08-31T00:00:00.000Z',
      'actor-command-receipt-role',
      'practitioner-command-receipt-role',
      'practitioner-role-outpatient-doctor',
      'outpatient-doctor',
      'run-command-receipt-role',
      'patient.create',
      '2'.repeat(64),
    )
    database.driver.prepare('UPDATE audit_head SET sequence = 1, hash = ?').run(receiptAuditHash)
    new FhirRepository(database).createProjection({
      workspaceId: 'workspace-command-receipt-role', epoch: 'epoch-command-receipt-role',
    }, {
      resourceType: 'AuditEvent', id: 'audit-command-receipt-role',
      code: { text: 'patient.create' }, outcome: { code: { code: '0' } },
    })
    database.driver.prepare(`
      INSERT INTO command_receipt (
        workspace_id, epoch, actor_id, operation, idempotency_key,
        request_hash, status, response_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)
    `).run(
      'workspace-command-receipt-role',
      'epoch-command-receipt-role',
      'actor-command-receipt-role',
      'patient.create',
      'patient-create-before-role-binding',
      '2'.repeat(64),
      JSON.stringify({ auditId: 'audit-command-receipt-role' }),
      '2026-08-31T00:00:00.000Z',
      '2026-08-31T00:00:00.000Z',
    )

    expect(applyMigrations(database)).toEqual({
      applied: [
        '0042_command-receipt-role.sql',
        '0043_dsh-agent-integration.sql',
        '0043_investigation-generation-provenance.sql',
        '0044_synthetic-patient-archive.sql',
        '0045_patient-persona.sql',
        '0046_consultation-turn.sql',
        '0047_clinical-request-kind.sql',
        '0048_imaging-case-preparation.sql',
        '0049_imaging-request.sql',
        '0050_scenario-generation-job-warning.sql',
        '0051_pathology-case-preparation.sql',
        '0052_pathology-request.sql',
        '0053_ai-model-binding.sql',
        '0054_consultation-recording.sql',
        '0055_consultation-history-ownership.sql',
        '0056_consultation-recording-control.sql',
        '0057_consultation-history-review.sql',
        '0058_consultation-sign-review.sql',
        '0059_consultation-history-summary.sql',
        '0060_doctor-recommendations.sql',
        '0060_z-recording-branch-staging.sql',
        '0061_clinical-document-history-fields.sql',
        '0061_consultation-recording-sources.sql',
        '0062_consultation-direct-recording.sql',
        '0063_integrated-document-recording.sql',
        '0064_clinical-document-quality.sql',
        '0064_incremental-recording.sql',
        '0065_incremental-recording-context.sql',
        '0066_recording-quality-consolidation.sql',
        '0067_dialogue-reply-attempts.sql',
        '0068_doctor-recommendation-execution.sql',
        '0069_inpatient-admission.sql',
        '0069_registration-numbering.sql',
        '0070_doctor-recommendation-consolidation-stage.sql',
        '0070_inpatient-orders.sql',
        '0071_inpatient-investigations-transfer.sql',
        '0071_model-usage.sql',
        '0071_payment-installments.sql',
        '0072_inpatient-surgery.sql',
        '0072_model-usage-control.sql',
        '0072_payment-history-pagination.sql',
        '0073_inpatient-discharge.sql',
        '0073_model-task-recovery.sql',
        '0074_host-model-waiting.sql',
        '0074_inpatient-record.sql',
        '0075_model-usage-dimensions.sql',
        '0075_payment-refunds.sql',
        '0075_refund-tenders.sql',
        '0076_inpatient-payments.sql',
        '0076_model-usage-retention.sql',
        '0077_inpatient-financial-adjustments.sql',
        '0077_model-usage-token-breakdown.sql',
        '0078_inpatient-material-reservation.sql',
        '0078_model-task-invalid-code.sql',
        '0079_doctor-consideration-disposition.sql',
        '0080_inpatient-record-archive-drg.sql',
        '0081_inpatient-drg-payer-review.sql',
        '0082_practitioner-role-medical-insurance.sql',
        '0090_insurance-benefits.sql',
        '0091_inpatient-insurance-adjustments.sql',
        '0092_authored-case-source.sql',
        '0092_outpatient-investigation-billing.sql',
        '0093_outpatient-investigation-draft-price.sql',
        '0093_synthetic-inpatient-case-materialization.sql',
        '0094_authored-exact-investigation.sql',
        '0095_inpatient-pci-selection.sql',
        '0096_inpatient-drg-followup.sql',
        '0097_model-usage-task-dimensions.sql',
        '0098_inpatient-drg-agent.sql',
        '0099_inpatient-surgery-material-events.sql', '0100_inpatient-drg-review.sql', '0101_inpatient-material-estimate.sql', '0101_shared-payment-collection.sql', '0102_inpatient-payment-collection.sql', '0102_surgery-reservation-completion-policy.sql', '0103_payment-collection-cutover.sql', '0104_inpatient-drg-explanation.sql', '0105_inpatient-material-plan.sql', '0106_inpatient-angiography.sql', '0107_inpatient-independent-review.sql', '0108_inpatient-guideline-advice.sql', '0109_postoperative-material-addendum.sql', '0109_reproductive-history.sql', '0110_multi-charge-payment-preview.sql', '0111_multi-charge-payment-collection.sql', '0112_medication-frequency.sql', '0113_functional-examination.sql', '0114_outpatient-follow-up-source.sql', '0115_clinical-risk-vitals.sql', '0116_guideline-topic-advice.sql', '0117_clinical-quality-override.sql', '0118_item-insurance-coverage.sql', '0119_medication-route.sql', '0120_surgery-notice-and-consent.sql', '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
      ],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(database.driver.prepare(`
      SELECT practitioner_role_id FROM command_receipt
      WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
        AND operation = ? AND idempotency_key = ?
    `).get(
      'workspace-command-receipt-role',
      'epoch-command-receipt-role',
      'actor-command-receipt-role',
      'patient.create',
      'patient-create-before-role-binding',
    )).toEqual({ practitioner_role_id: 'practitioner-role-outpatient-doctor' })
    database.close()
  })

  it('persists Synthea localization provenance and warnings in the Profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-profile-localization-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-profile-localization',
      scenarioId: 'scenario-profile-localization',
      scenarioRunId: 'run-profile-localization',
      workspaceId: 'workspace-profile-localization',
      workspaceName: 'Profile localization',
    })
    const localization = syntheaCnLocalizationProvenanceSchema.parse({
      clinicalDisplay: {
        catalogSha256: 'f'.repeat(64),
        language: 'zh-CN',
        projectionId: 'synthea-zh-cn@2026-08-30.r1',
        recordCount: 2180,
        reviewMode: 'experimental-preview',
      },
      dependencies: [
        candidateDependency('geography-cn', '2026-08-29.r1', 'a'),
        candidateDependency('names-cn', '40.37.0.r1', 'b'),
        candidateDependency('population-cn', 'WPP2024.r1', 'c'),
      ],
      identityAlgorithm: 'synthetic-identity-v1',
      profileContentHash: 'd'.repeat(64),
      profileId: 'synthea-cn@2026-08-29.r3',
      syntheaCommit: 'e'.repeat(40),
    })
    const localizedProfile = createProfile({
      batchId: 'batch-profile-localization',
      createdAt: '2026-08-30T00:00:00.000Z',
      localization,
      translationWarning,
      workspaceId: 'workspace-profile-localization',
    })
    const repository = new SyntheticPatientProfileRepository(database)
    repository.createBatch([localizedProfile], 'actor-profile-localization')

    expect(repository.get(localizedProfile.workspaceId, localizedProfile.profileId)?.source.localization)
      .toEqual(localization)
    expect(repository.get(localizedProfile.workspaceId, localizedProfile.profileId)?.source.raw)
      .toEqual(localizedProfile.source.raw)
    expect(repository.getRevision(
      localizedProfile.workspaceId,
      localizedProfile.profileId,
      1,
    )?.source.localization).toEqual(localization)
    expect(repository.get(localizedProfile.workspaceId, localizedProfile.profileId)
      ?.source.translationWarning).toEqual(translationWarning)
    database.close()
  })

  it('preserves immutable source and earlier demographics across Profile revisions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-profile-mapping-provenance-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-profile-mapping',
      scenarioId: 'scenario-profile-mapping',
      scenarioRunId: 'run-profile-mapping',
      workspaceId: 'workspace-profile-mapping',
      workspaceName: 'Profile mapping migration',
    })
    const generated = createProfile({
      batchId: 'batch-profile-revision',
      createdAt: '2026-08-28T00:00:00.000Z',
      workspaceId: 'workspace-profile-mapping',
    })
    const repository = new SyntheticPatientProfileRepository(database)
    repository.createBatch([generated], 'actor-profile-mapping')
    expect(repository.update({
      ...generated,
      demographics: { ...generated.demographics, gender: 'unknown' },
      identity: { ...generated.identity, displayName: 'Revised profile' },
      revision: 2,
      updatedAt: '2026-08-28T01:00:00.000Z',
    }, 1, 'actor-profile-mapping')).toBe(true)
    expect(repository.getRevision(generated.workspaceId, generated.profileId, 1)).toMatchObject({
      demographics: generated.demographics,
      identity: generated.identity,
      source: generated.source,
    })
    expect(repository.getRevision(generated.workspaceId, generated.profileId, 2)).toMatchObject({
      demographics: { ...generated.demographics, gender: 'unknown' },
      identity: { ...generated.identity, displayName: 'Revised profile' },
      source: generated.source,
    })
    database.close()
  })

  it('preserves existing outpatient cases while adding Virtual Patient consultation state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-virtual-patient-migration-'))
    temporaryDirectories.push(directory)
    const legacyMigrationDirectory = join(directory, 'legacy-migrations')
    await mkdir(legacyMigrationDirectory)
    for (const migration of [
      '0000_foundation.sql',
      '0001_identity.sql',
      '0002_scenario.sql',
      '0003_outpatient-workflow.sql',
      '0004_clinical-signing.sql',
      '0005_partial-dispensing.sql',
      '0006_queue-pagination.sql',
      '0007_prescription-review.sql',
    ]) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    expect(applyMigrations(database, legacyMigrationDirectory).schemaVersion).toBe(8)
    const context = { epoch: 'epoch-legacy', workspaceId: 'workspace-legacy' }
    database.driver.prepare(`
      INSERT INTO scenario_definition (
        scenario_id, version, kind, schema_version, clinical_review_json
      ) VALUES (?, ?, ?, ?, ?)
    `).run('candidate-fever-outpatient-v1', '1.0.0', 'candidate', '1', null)
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'candidate-fever-outpatient-v1',
      scenarioRunId: 'run-legacy',
      workspaceName: '合成升级工作区',
    })
    database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id,
        deterministic_seed, virtual_time, initial_state_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'run-legacy',
      'candidate-fever-outpatient-v1',
      20260824,
      '2026-08-24T09:00:00+08:00',
      'legacy-state',
    )
    database.driver.prepare(`
      INSERT INTO scenario_hidden_fact (
        workspace_id, epoch, fact_code, value_json
      ) VALUES (?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'respiratory-pathogen',
      JSON.stringify({ code: 'influenza-a', detected: true }),
    )
    database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en,
        price_fen, version, active, config_json
      ) VALUES (?, ?, ?, 'department', ?, ?, ?, 0, 1, 1, '{}')
    `).run(
      context.workspaceId,
      context.epoch,
      'department-legacy',
      'LEGACY',
      '合成升级科室',
      'Synthetic upgrade department',
    )
    database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id,
        registration_id, encounter_id, account_id, department_id, location_id,
        triage_task_id, status, arrived_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting-triage', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'case-legacy',
      'run-legacy',
      'patient-legacy',
      'registration-legacy',
      'encounter-legacy',
      'account-legacy',
      'department-legacy',
      'location-legacy',
      'task-triage-legacy',
      '2026-08-24T09:00:00+08:00',
      '2026-08-24T09:00:00+08:00',
    )

    await copyFile(
      join(process.cwd(), 'drizzle', '0008_virtual-patient-intake.sql'),
      join(legacyMigrationDirectory, '0008_virtual-patient-intake.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0008_virtual-patient-intake.sql'],
      schemaVersion: 9,
    })
    const caseColumns = database.driver.prepare('PRAGMA table_info(outpatient_case)').all() as Array<{
      name: string
    }>
    expect(caseColumns.map(column => column.name)).toContain('initial_task_id')
    expect(caseColumns.map(column => column.name)).not.toContain('triage_task_id')
    const virtualPatientColumns = database.driver.prepare('PRAGMA table_info(virtual_patient)').all() as Array<{
      name: string
    }>
    expect(virtualPatientColumns.map(column => column.name)).toEqual([
      'workspace_id',
      'epoch',
      'virtual_patient_id',
      'version',
      'patient_id',
      'clinical_summary_json',
      'available',
    ])
    expect(database.driver.prepare(`
      SELECT case_id, initial_task_id, status FROM outpatient_case
      WHERE workspace_id = ? AND epoch = ?
    `).get(context.workspaceId, context.epoch)).toEqual({
      case_id: 'case-legacy',
      initial_task_id: 'task-triage-legacy',
      status: 'awaiting-triage',
    })
    database.driver.prepare(`
      INSERT INTO virtual_patient (
        workspace_id, epoch, virtual_patient_id, version, patient_id,
        clinical_summary_json, available
      ) VALUES (?, ?, ?, 1, ?, ?, 1)
    `).run(
      context.workspaceId,
      context.epoch,
      'virtual-patient-fever-001',
      'patient-legacy',
      JSON.stringify({
        chiefComplaint: '发热 1 天。',
        summary: '合成升级摘要。',
        vitalSigns: {
          bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
          oxygenSaturationPct: 98,
          pulseBpm: 96,
          respirationBpm: 20,
          temperatureC: 38.6,
        },
      }),
    )
    database.driver.prepare(`
      INSERT INTO virtual_patient_case (
        workspace_id, epoch, virtual_patient_id, case_id
      ) VALUES (?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, 'virtual-patient-fever-001', 'case-legacy')
    database.driver.prepare(`
      INSERT INTO virtual_patient (
        workspace_id, epoch, virtual_patient_id, version, patient_id,
        clinical_summary_json, available
      ) SELECT workspace_id, epoch, ?, version, ?, clinical_summary_json, available
      FROM virtual_patient
      WHERE workspace_id = ? AND epoch = ? AND virtual_patient_id = ?
    `).run(
      'virtual-patient-second',
      'patient-second',
      context.workspaceId,
      context.epoch,
      'virtual-patient-fever-001',
    )
    expect(() => database.driver.prepare(`
      INSERT INTO virtual_patient_case (
        workspace_id, epoch, virtual_patient_id, case_id
      ) VALUES (?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'virtual-patient-second',
      'case-legacy',
    )).toThrow(/UNIQUE constraint failed/)
    expect(() => database.driver.prepare(`
      INSERT INTO virtual_patient_case (
        workspace_id, epoch, virtual_patient_id, case_id
      ) VALUES (?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'virtual-patient-second',
      'case-missing',
    )).toThrow(/FOREIGN KEY constraint failed/)

    await copyFile(
      join(process.cwd(), 'drizzle', '0009_consultation-record.sql'),
      join(legacyMigrationDirectory, '0009_consultation-record.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0009_consultation-record.sql'],
      schemaVersion: 10,
    })
    expect(database.driver.prepare(`
      SELECT case_id, version FROM consultation
      WHERE workspace_id = ? AND epoch = ?
    `).all(context.workspaceId, context.epoch)).toEqual([{
      case_id: 'case-legacy',
      version: 1,
    }])
    const expectedQuestionRules = [{
      answer_text: '昨天傍晚开始发热，最高量到 38.7 °C。',
      fact_code: null,
      ordinal: 1,
      question_code: 'symptom-onset',
      question_text: '什么时候开始发热？',
      revealed_answer_text: null,
      rule_version: 1,
    }, {
      answer_text: '咽痛，吞咽时更明显，没有气促。',
      fact_code: null,
      ordinal: 2,
      question_code: 'associated-symptoms',
      question_text: '除了发热，还有哪里不舒服？',
      revealed_answer_text: null,
      rule_version: 1,
    }, {
      answer_text: '目前还不知道，需要等检查结果。',
      fact_code: 'respiratory-pathogen',
      ordinal: 3,
      question_code: 'infection-cause',
      question_text: '知道是什么感染引起的吗？',
      revealed_answer_text: '检验结果显示是甲型流感病毒感染。',
      rule_version: 1,
    }]
    const readQuestionRules = (ruleContext: typeof context) => database.driver.prepare(`
      SELECT question_code, ordinal, question_text, answer_text,
        fact_code, revealed_answer_text, rule_version
      FROM virtual_patient_question_rule
      WHERE workspace_id = ? AND epoch = ? AND virtual_patient_id = ?
      ORDER BY ordinal
    `).all(
      ruleContext.workspaceId,
      ruleContext.epoch,
      'virtual-patient-fever-001',
    )
    expect(readQuestionRules(context)).toEqual([])

    const seededContext = { epoch: 'epoch-checkpoint', workspaceId: 'workspace-checkpoint' }
    new WorkspaceRepository(database).install({
      ...seededContext,
      scenarioId: 'candidate-fever-outpatient-v1',
      scenarioRunId: 'run-checkpoint',
      workspaceName: '合成 Checkpoint 工作区',
    })
    database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id,
        deterministic_seed, virtual_time, initial_state_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      seededContext.workspaceId,
      seededContext.epoch,
      'run-checkpoint',
      'candidate-fever-outpatient-v1',
      20260824,
      '2026-08-24T09:00:00+08:00',
      'checkpoint-state',
    )
    database.driver.prepare(`
      INSERT INTO scenario_hidden_fact (
        workspace_id, epoch, fact_code, value_json
      ) VALUES (?, ?, ?, ?)
    `).run(
      seededContext.workspaceId,
      seededContext.epoch,
      'respiratory-pathogen',
      JSON.stringify({ code: 'influenza-a', detected: true }),
    )
    database.driver.prepare(`
      INSERT INTO virtual_patient (
        workspace_id, epoch, virtual_patient_id, version, patient_id,
        clinical_summary_json, available
      ) SELECT ?, ?, virtual_patient_id, version, ?, clinical_summary_json, available
      FROM virtual_patient
      WHERE workspace_id = ? AND epoch = ? AND virtual_patient_id = ?
    `).run(
      seededContext.workspaceId,
      seededContext.epoch,
      'patient-checkpoint',
      context.workspaceId,
      context.epoch,
      'virtual-patient-fever-001',
    )
    const insertQuestionRule = database.driver.prepare(`
      INSERT INTO virtual_patient_question_rule (
        workspace_id, epoch, virtual_patient_id, question_code,
        rule_version, ordinal, question_text, answer_text,
        fact_code, revealed_answer_text
      ) VALUES (?, ?, 'virtual-patient-fever-001', ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const question of expectedQuestionRules) {
      insertQuestionRule.run(
        seededContext.workspaceId,
        seededContext.epoch,
        question.question_code,
        question.rule_version,
        question.ordinal,
        question.question_text,
        question.answer_text,
        question.fact_code,
        question.revealed_answer_text,
      )
    }
    expect(readQuestionRules(seededContext)).toEqual(expectedQuestionRules)

    await copyFile(
      join(process.cwd(), 'drizzle', '0010_consultation-question-backfill.sql'),
      join(legacyMigrationDirectory, '0010_consultation-question-backfill.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0010_consultation-question-backfill.sql'],
      schemaVersion: 11,
    })
    expect(readQuestionRules(context)).toEqual(expectedQuestionRules)
    expect(readQuestionRules(seededContext)).toEqual(expectedQuestionRules)
    database.driver.prepare(`
      INSERT INTO signed_clinical_document (
        workspace_id, epoch, document_id, case_id, composition_id, bundle_id,
        provenance_id, signed_by, signed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'document-legacy-root',
      'case-legacy',
      'composition-legacy-root',
      'bundle-legacy-root',
      'provenance-legacy-root',
      'actor-legacy-doctor',
      '2026-08-24T09:00:00+08:00',
    )
    await copyFile(
      join(process.cwd(), 'drizzle', '0011_structured-clinical-document.sql'),
      join(legacyMigrationDirectory, '0011_structured-clinical-document.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0011_structured-clinical-document.sql'],
      schemaVersion: 12,
    })
    expect(database.driver.prepare('PRAGMA table_info(clinical_document_draft)').all()).toHaveLength(7)
    expect(database.driver.prepare('PRAGMA table_info(clinical_document_sign_preview)').all()).toHaveLength(9)
    database.driver.prepare(`
      INSERT INTO clinical_document_sign_preview (
        workspace_id, epoch, preview_id, case_id, draft_version,
        summary_json, token_hash, expires_at
      ) VALUES (?, ?, ?, ?, 1, '{}', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'preview-before-context-binding',
      'case-legacy',
      'legacy-token-hash',
      '2026-08-24T09:05:00+08:00',
    )
    await copyFile(
      join(process.cwd(), 'drizzle', '0012_structured-clinical-document-preview-binding.sql'),
      join(legacyMigrationDirectory, '0012_structured-clinical-document-preview-binding.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0012_structured-clinical-document-preview-binding.sql'],
      schemaVersion: 13,
    })
    expect(database.driver.prepare('PRAGMA table_info(clinical_document_sign_preview)').all()).toHaveLength(11)
    expect(database.driver.prepare(`
      SELECT actor_context_hash, encounter_version
      FROM clinical_document_sign_preview
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
    `).get(
      context.workspaceId,
      context.epoch,
      'preview-before-context-binding',
    )).toEqual({ actor_context_hash: '', encounter_version: '' })
    await copyFile(
      join(process.cwd(), 'drizzle', '0013_laboratory-request-lifecycle.sql'),
      join(legacyMigrationDirectory, '0013_laboratory-request-lifecycle.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0013_laboratory-request-lifecycle.sql'],
      schemaVersion: 14,
    })
    expect(database.driver.prepare(`
      SELECT item_id FROM outpatient_catalog
      WHERE workspace_id = ? AND epoch = ? AND item_id IN ('lab-cbc', 'lab-crp')
      ORDER BY item_id
    `).all(context.workspaceId, context.epoch)).toEqual([
      { item_id: 'lab-cbc' },
      { item_id: 'lab-crp' },
    ])
    expect(database.driver.prepare('PRAGMA table_info(laboratory_request_state)').all()).toHaveLength(8)
    expect(database.driver.prepare('PRAGMA table_info(laboratory_request)').all()).toHaveLength(17)
    expect(() => database.driver.prepare(`
      INSERT INTO laboratory_request_state (
        workspace_id, epoch, case_id, version, draft_catalog_item_id,
        updated_by, updated_at
      ) VALUES (?, ?, ?, 1, 'lab-cbc', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'case-legacy',
      'actor-legacy-doctor',
      '2026-08-24T09:00:00+08:00',
    )).toThrow(/CHECK constraint failed/)
    expect(() => database.driver.prepare(`
      INSERT INTO signed_clinical_document (
        workspace_id, epoch, document_id, case_id, composition_id, bundle_id,
        provenance_id, signed_by, signed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'document-second-root',
      'case-legacy',
      'composition-second-root',
      'bundle-second-root',
      'provenance-second-root',
      'actor-legacy-doctor',
      '2026-08-24T09:01:00+08:00',
    )).toThrow(/UNIQUE constraint failed/)
    expect(database.driver.prepare(`
      INSERT INTO signed_clinical_document (
        workspace_id, epoch, document_id, case_id, composition_id, bundle_id,
        provenance_id, revision_of_document_id, signed_by, signed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'document-legacy-revision',
      'case-legacy',
      'composition-legacy-revision',
      'bundle-legacy-revision',
      'provenance-legacy-revision',
      'document-legacy-root',
      'actor-legacy-doctor',
      '2026-08-24T09:02:00+08:00',
    ).changes).toBe(1)
    const consultationRecordColumns = database.driver.prepare(
      'PRAGMA table_info(consultation_record)',
    ).all() as Array<{ name: string }>
    expect(consultationRecordColumns.map(column => column.name)).toEqual([
      'workspace_id',
      'epoch',
      'record_id',
      'case_id',
      'sequence',
      'question_code',
      'question_text',
      'answer_text',
      'rule_version',
      'asked_by_actor_id',
      'asked_by_practitioner_id',
      'recorded_at',
    ])
    await copyFile(
      join(process.cwd(), 'drizzle', '0014_laboratory-report.sql'),
      join(legacyMigrationDirectory, '0014_laboratory-report.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0014_laboratory-report.sql'],
      schemaVersion: 15,
    })
    expect((database.driver.prepare(
      'PRAGMA table_info(laboratory_request)',
    ).all() as Array<{ name: string }>).map(column => column.name)).toContain(
      'diagnostic_report_id',
    )
    for (const migration of [
      '0015_laboratory-report-acknowledgement.sql',
      '0016_laboratory-report-revision.sql',
      '0017_diagnosis-draft.sql',
    ]) {
      await copyFile(
        join(process.cwd(), 'drizzle', migration),
        join(legacyMigrationDirectory, migration),
      )
    }
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: [
        '0015_laboratory-report-acknowledgement.sql',
        '0016_laboratory-report-revision.sql',
        '0017_diagnosis-draft.sql',
      ],
      schemaVersion: 18,
    })
    expect((database.driver.prepare(
      'PRAGMA table_info(laboratory_report_acknowledgement)',
    ).all() as Array<{ name: string }>).map(column => column.name)).toContain(
      'request_version',
    )
    expect((database.driver.prepare(
      'PRAGMA table_info(laboratory_report_revision)',
    ).all() as Array<{ name: string }>).map(column => column.name)).toContain(
      'revision_of_diagnostic_report_id',
    )
    expect((database.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name LIKE 'diagnosis_%'
      ORDER BY name
    `).all() as Array<{ name: string }>).map(row => row.name)).toEqual([
      'diagnosis_catalog',
      'diagnosis_confirmation',
      'diagnosis_entry',
      'diagnosis_state',
    ])
    expect(database.driver.prepare(`
      SELECT item_id, code FROM diagnosis_catalog
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY item_id
    `).all(context.workspaceId, context.epoch)).toEqual([
      { code: 'J06.9', item_id: 'diagnosis-acute-upper-respiratory-infection' },
      { code: 'R50.9', item_id: 'diagnosis-fever' },
      { code: 'J10.1', item_id: 'diagnosis-influenza' },
    ])
    expect(() => database.driver.prepare(`
      INSERT INTO diagnosis_state (
        workspace_id, epoch, case_id, version, status, draft_json,
        updated_by, updated_at
      ) VALUES (?, ?, ?, 1, 'confirmed', ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'case-legacy',
      JSON.stringify({ entries: [] }),
      'actor-legacy-doctor',
      '2026-08-24T09:03:00+08:00',
    )).toThrow(/CHECK constraint failed/)
    database.driver.prepare(`
      INSERT INTO diagnosis_state (
        workspace_id, epoch, case_id, version, status, draft_json,
        updated_by, updated_at
      ) VALUES (?, ?, ?, 2, 'confirmed', NULL, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'case-legacy',
      'actor-legacy-doctor',
      '2026-08-24T09:03:00+08:00',
    )
    const insertDiagnosisConfirmation = database.driver.prepare(`
      INSERT INTO diagnosis_confirmation (
        workspace_id, epoch, confirmation_id, case_id, provenance_id,
        confirmed_by_actor_id, confirmed_by_practitioner_role_id, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    expect(() => insertDiagnosisConfirmation.run(
      context.workspaceId,
      context.epoch,
      'confirmation-missing-provenance',
      'case-legacy',
      'provenance-missing',
      'actor-legacy-doctor',
      'role-legacy-doctor',
      '2026-08-24T09:03:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    const insertFhirResource = database.driver.prepare(`
      INSERT INTO fhir_resource (
        workspace_id, epoch, resource_type, resource_id, version_id,
        last_updated, owner_kind, content_json, content_hash
      ) VALUES (?, ?, ?, ?, 1, ?, 'his-command', ?, ?)
    `)
    for (const [resourceType, resourceId] of [
      ['Provenance', 'provenance-diagnosis-legacy'],
      ['Condition', 'condition-legacy-primary'],
      ['Condition', 'condition-legacy-second-primary'],
    ]) {
      insertFhirResource.run(
        context.workspaceId,
        context.epoch,
        resourceType,
        resourceId,
        '2026-08-24T09:03:00+08:00',
        JSON.stringify({ id: resourceId, resourceType }),
        `hash-${resourceId}`,
      )
    }
    insertDiagnosisConfirmation.run(
      context.workspaceId,
      context.epoch,
      'confirmation-legacy',
      'case-legacy',
      'provenance-diagnosis-legacy',
      'actor-legacy-doctor',
      'role-legacy-doctor',
      '2026-08-24T09:03:00+08:00',
    )
    const insertDiagnosisEntry = database.driver.prepare(`
      INSERT INTO diagnosis_entry (
        workspace_id, epoch, confirmation_id, ordinal,
        condition_id, catalog_item_id, role
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    expect(() => insertDiagnosisEntry.run(
      context.workspaceId,
      context.epoch,
      'confirmation-legacy',
      1,
      'condition-missing',
      'diagnosis-influenza',
      'primary',
    )).toThrow(/FOREIGN KEY constraint failed/)
    insertDiagnosisEntry.run(
      context.workspaceId,
      context.epoch,
      'confirmation-legacy',
      1,
      'condition-legacy-primary',
      'diagnosis-influenza',
      'primary',
    )
    expect(() => insertDiagnosisEntry.run(
      context.workspaceId,
      context.epoch,
      'confirmation-legacy',
      2,
      'condition-legacy-second-primary',
      'diagnosis-fever',
      'primary',
    )).toThrow(/UNIQUE constraint failed/)
    expect(database.driver.prepare(`
      SELECT value_json FROM scenario_hidden_fact
      WHERE workspace_id = ? AND epoch = ? AND fact_code = 'laboratory-results'
    `).get(context.workspaceId, context.epoch)).toBeUndefined()
    const insertMedicationCatalog = database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en,
        price_fen, version, active, config_json
      ) VALUES (?, ?, ?, 'medication', ?, ?, ?, ?, 1, 1, ?)
    `)
    const legacyOseltamivirConfig = '{"dose":"75 mg","frequency":"BID","allowedDoseTexts":["75 mg"],"allowedFrequencyCodes":["BID"],"allowedCombinationIds":["medication-acetaminophen"]}'
    const legacyAcetaminophenConfig = '{"dose":"0.5 g","frequency":"PRN","allowedDoseTexts":["0.5 g"],"allowedFrequencyCodes":["PRN"],"allowedCombinationIds":["medication-oseltamivir"]}'
    insertMedicationCatalog.run(
      context.workspaceId,
      context.epoch,
      'medication-oseltamivir',
      'OSELTAMIVIR',
      '磷酸奥司他韦胶囊',
      'Oseltamivir phosphate capsules',
      760,
      legacyOseltamivirConfig,
    )
    insertMedicationCatalog.run(
      context.workspaceId,
      context.epoch,
      'medication-acetaminophen',
      'ACETAMINOPHEN',
      '对乙酰氨基酚片',
      'Acetaminophen tablets',
      120,
      legacyAcetaminophenConfig,
    )
    database.driver.prepare(`
      INSERT INTO user (
        id, name, email, email_verified, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?)
    `).run(
      'user-legacy-doctor',
      '合成升级医生',
      'legacy-doctor@example.invalid',
      1,
      1,
    )
    database.driver.prepare(`
      INSERT INTO workspace_membership (
        membership_id, workspace_id, user_id, actor_id, status, created_at
      ) VALUES (?, ?, ?, ?, 'active', ?)
    `).run(
      'membership-legacy-doctor',
      context.workspaceId,
      'user-legacy-doctor',
      'actor-legacy-doctor',
      '2026-08-24T09:00:00+08:00',
    )
    database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES (?, ?, ?, 'outpatient-doctor', ?, ?, 1)
    `).run(
      context.workspaceId,
      'role-legacy-doctor',
      'practitioner-legacy-doctor',
      'organization-legacy',
      'location-legacy',
    )
    await copyFile(
      join(process.cwd(), 'drizzle', '0018_prescription-conclusion.sql'),
      join(legacyMigrationDirectory, '0018_prescription-conclusion.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0018_prescription-conclusion.sql'],
      schemaVersion: 19,
    })
    expect((database.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN (
        'no_medication_conclusion',
        'prescription_authorship',
        'prescription_draft_state',
        'prescription_withdrawal'
      )
      ORDER BY name
    `).all() as Array<{ name: string }>).map(row => row.name)).toEqual([
      'no_medication_conclusion',
      'prescription_authorship',
      'prescription_draft_state',
      'prescription_withdrawal',
    ])
    expect((database.driver.prepare(
      'PRAGMA table_info(prescription)',
    ).all() as Array<{ name: string }>).map(column => column.name)).not.toContain(
      'authored_by_practitioner_role_id',
    )
    expect((database.driver.prepare(
      'PRAGMA table_info(prescription_item)',
    ).all() as Array<{ name: string }>).map(column => column.name)).toContain(
      'course_days',
    )
    database.driver.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        status, version, authored_by, authored_at, signed_at
      ) VALUES (?, ?, ?, ?, ?, 'signed', 1, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'prescription-v19-identity-check',
      'case-legacy',
      'CM-RX-IDENTITY-CHECK',
      'actor-legacy-doctor',
      '2026-08-24T09:04:00+08:00',
      '2026-08-24T09:04:00+08:00',
    )
    expect(() => database.driver.prepare(`
      INSERT INTO prescription_draft_state (
        workspace_id, epoch, case_id, version, draft_json, updated_by, updated_at
      ) VALUES (?, ?, ?, 1, NULL, 'actor-missing', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'case-legacy',
      '2026-08-24T09:04:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    const insertPrescriptionAuthorship = database.driver.prepare(`
      INSERT INTO prescription_authorship (
        workspace_id, epoch, prescription_id,
        authored_by_actor_id, authored_by_practitioner_role_id
      ) VALUES (?, ?, ?, ?, ?)
    `)
    expect(() => insertPrescriptionAuthorship.run(
      context.workspaceId,
      context.epoch,
      'prescription-v19-identity-check',
      'actor-missing',
      'role-legacy-doctor',
    )).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insertPrescriptionAuthorship.run(
      context.workspaceId,
      context.epoch,
      'prescription-v19-identity-check',
      'actor-legacy-doctor',
      'role-missing',
    )).toThrow(/FOREIGN KEY constraint failed/)
    const insertNoMedicationConclusion = database.driver.prepare(`
      INSERT INTO no_medication_conclusion (
        workspace_id, epoch, conclusion_id, case_id, version,
        authored_by_actor_id, authored_by_practitioner_role_id, authored_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `)
    expect(() => insertNoMedicationConclusion.run(
      context.workspaceId,
      context.epoch,
      'no-medication-v19-invalid-actor',
      'case-legacy',
      'actor-missing',
      'role-legacy-doctor',
      '2026-08-24T09:04:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insertNoMedicationConclusion.run(
      context.workspaceId,
      context.epoch,
      'no-medication-v19-invalid-role',
      'case-legacy',
      'actor-legacy-doctor',
      'role-missing',
      '2026-08-24T09:04:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    const insertPrescriptionWithdrawal = database.driver.prepare(`
      INSERT INTO prescription_withdrawal (
        workspace_id, epoch, withdrawal_id, prescription_id, version,
        withdrawn_by_actor_id, withdrawn_by_practitioner_role_id, withdrawn_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `)
    expect(() => insertPrescriptionWithdrawal.run(
      context.workspaceId,
      context.epoch,
      'withdrawal-v19-invalid-actor',
      'prescription-v19-identity-check',
      'actor-missing',
      'role-legacy-doctor',
      '2026-08-24T09:04:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insertPrescriptionWithdrawal.run(
      context.workspaceId,
      context.epoch,
      'withdrawal-v19-invalid-role',
      'prescription-v19-identity-check',
      'actor-legacy-doctor',
      'role-missing',
      '2026-08-24T09:04:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    expect(database.driver.prepare(`
      SELECT item_id, config_json
      FROM outpatient_catalog
      WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
      ORDER BY item_id
    `).all(context.workspaceId, context.epoch)).toEqual([
      {
        config_json: legacyAcetaminophenConfig,
        item_id: 'medication-acetaminophen',
      },
      {
        config_json: legacyOseltamivirConfig,
        item_id: 'medication-oseltamivir',
      },
    ])
    const repository = new FhirRepository(database)
    repository.create(context, {
      resourceType: 'PractitionerRole',
      id: 'role-legacy-doctor',
      active: true,
      code: [{ text: 'outpatient-doctor' }],
    })
    repository.create(context, {
      resourceType: 'Task',
      id: 'task-doctor-legacy',
      status: 'in-progress',
      intent: 'order',
      owner: { reference: 'PractitionerRole/role-legacy-doctor' },
      authoredOn: '2026-08-24T09:01:00+08:00',
      executionPeriod: { start: '2026-08-24T09:02:00+08:00' },
    })
    database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES (?, ?, ?, 'outpatient-doctor', ?, ?, 1)
    `).run(
      context.workspaceId,
      'role-direct-intake-doctor',
      'practitioner-direct-intake-doctor',
      'organization-legacy',
      'location-legacy',
    )
    repository.create(context, {
      resourceType: 'PractitionerRole',
      id: 'role-direct-intake-doctor',
      active: true,
      code: [{ text: 'outpatient-doctor' }],
    })
    repository.create(context, {
      resourceType: 'Task',
      id: 'task-direct-intake',
      status: 'in-progress',
      intent: 'order',
      owner: { reference: 'PractitionerRole/role-legacy-doctor' },
      authoredOn: '2026-08-24T09:03:00+08:00',
      executionPeriod: { start: '2026-08-24T09:03:00+08:00' },
    })
    database.driver.prepare(`
      UPDATE outpatient_case
      SET doctor_task_id = 'task-doctor-legacy', status = 'first-visit'
      WHERE workspace_id = ? AND epoch = ? AND case_id = 'case-legacy'
    `).run(context.workspaceId, context.epoch)
    database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id,
        registration_id, encounter_id, account_id, department_id, location_id,
        initial_task_id, doctor_task_id, status, arrived_at, updated_at
      ) SELECT
        workspace_id, epoch, 'case-direct-intake', scenario_run_id, patient_id,
        'registration-direct-intake', 'encounter-direct-intake', 'account-direct-intake',
        department_id, location_id, 'task-direct-intake', 'task-direct-intake',
        'first-visit', '2026-08-24T09:03:00+08:00', '2026-08-24T09:03:00+08:00'
      FROM outpatient_case
      WHERE workspace_id = ? AND epoch = ? AND case_id = 'case-legacy'
    `).run(context.workspaceId, context.epoch)
    const directIntakeRequestHash = 'direct-intake-request-hash'
    database.driver.prepare(`
      INSERT INTO command_receipt (
        workspace_id, epoch, actor_id, operation, idempotency_key,
        request_hash, status, response_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'virtual-patient.start-consultation', ?, ?, 'completed', ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'actor-direct-intake-doctor',
      'direct-intake-idempotency-key',
      directIntakeRequestHash,
      JSON.stringify({ data: { caseId: 'case-direct-intake' } }),
      '2026-08-24T09:03:00+08:00',
      '2026-08-24T09:03:00+08:00',
    )
    database.driver.prepare(`
      INSERT INTO audit_log (
        workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
        real_timestamp, actor_id, practitioner_id, practitioner_role_id,
        role_code, scenario_run_id, operation, outcome, request_hash
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'outpatient-doctor', ?,
        'virtual-patient.start-consultation', 'success', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'audit-direct-intake',
      'legacy-audit-head',
      'legacy-audit-current',
      '2026-08-24T09:03:00+08:00',
      'actor-direct-intake-doctor',
      'practitioner-direct-intake-doctor',
      'role-direct-intake-doctor',
      'run-legacy',
      directIntakeRequestHash,
    )
    await copyFile(
      join(process.cwd(), 'drizzle', '0019_outpatient-case-responsibility.sql'),
      join(legacyMigrationDirectory, '0019_outpatient-case-responsibility.sql'),
    )
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: ['0019_outpatient-case-responsibility.sql'],
      schemaVersion: 20,
    })
    expect(database.driver.prepare(`
      SELECT case_id, practitioner_role_id, assigned_at
      FROM outpatient_case_responsibility
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY case_id
    `).all(context.workspaceId, context.epoch)).toEqual([{
      assigned_at: '2026-08-24T09:03:00+08:00',
      case_id: 'case-direct-intake',
      practitioner_role_id: 'role-direct-intake-doctor',
    }, {
      assigned_at: '2026-08-24T09:02:00+08:00',
      case_id: 'case-legacy',
      practitioner_role_id: 'role-legacy-doctor',
    }])
    expect(() => database.driver.prepare(`
      INSERT INTO outpatient_case_responsibility (
        workspace_id, epoch, case_id, practitioner_role_id, assigned_at
      ) VALUES (?, ?, 'case-missing', 'role-legacy-doctor', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      '2026-08-24T09:03:00+08:00',
    )).toThrow(/FOREIGN KEY constraint failed/)
    const remainingMigrations = [
      '0020_scenario-dataset.sql',
      '0021_scenario-generation-job.sql',
      '0022_laboratory-request-repeat.sql',
      '0023_consultation-second-ask.sql',
      '0024_synthetic-patient-profile.sql',
      '0025_reference-data-provenance.sql',
      '0026_profile-mapping-provenance.sql',
      '0027_service-catalog-search.sql',
      '0028_synthea-localization-provenance.sql',
      '0029_synthetic-case.sql',
      '0030_diagnosis-reference-snapshot.sql',
      '0031_prescription-reference-snapshot.sql',
      '0032_laboratory-reference-snapshot.sql',
      '0033_patient-brief.sql',
      '0034_synthetic-case-materialization.sql',
      '0035_investigation-result-snapshot.sql',
      '0036_retire-scenario-dataset.sql',
      '0037_synthea-translation-warning.sql',
      '0038_diagnosis-confirmation-revision.sql',
      '0039_agent-capability-grant.sql',
      '0040_synthetic-case-consultation.sql',
      '0041_workspace-actor.sql',
      '0042_command-receipt-role.sql',
      '0043_dsh-agent-integration.sql',
    ]
    for (const migration of remainingMigrations) {
      await copyFile(
        join(process.cwd(), 'drizzle', migration),
        join(legacyMigrationDirectory, migration),
      )
    }
    expect(applyMigrations(database, legacyMigrationDirectory)).toEqual({
      applied: remainingMigrations,
      schemaVersion: 44,
    })
    expect(database.driver.prepare(`
      SELECT confirmation_id, revision_number, supersedes_confirmation_id
      FROM diagnosis_confirmation
      WHERE workspace_id = ? AND epoch = ? AND case_id = 'case-legacy'
    `).get(context.workspaceId, context.epoch)).toEqual({
      confirmation_id: 'confirmation-legacy',
      revision_number: 1,
      supersedes_confirmation_id: null,
    })
    expect(database.driver.prepare(`
      SELECT condition_id, coding_snapshot_json FROM diagnosis_entry
      WHERE workspace_id = ? AND epoch = ? AND confirmation_id = 'confirmation-legacy'
    `).get(context.workspaceId, context.epoch)).toMatchObject({
      condition_id: 'condition-legacy-primary',
      coding_snapshot_json: expect.stringContaining('J10.1'),
    })
    for (const migration of (await readdir(join(process.cwd(), 'drizzle'))).filter(name => name.endsWith('.sql') && name < '0045')) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    applyMigrations(database, legacyMigrationDirectory)
    const profile = createProfile({ batchId: 'legacy-persona-batch', createdAt: '2026-08-24T09:00:00+08:00', workspaceId: context.workspaceId })
    // 固定旧库结构，不用要求最新 provider_id/authoring_json 列的当前 repository 造旧数据。
    database.driver.prepare(`INSERT INTO synthetic_patient_profile (
      workspace_id, profile_id, batch_id, batch_name, source_patient_id, revision, display_name, mrn,
      identity_json, demographics_json, source_hash, raw_source_json, generation_json,
      created_by_actor_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'actor-legacy-doctor', ?, ?)`)
      .run(profile.workspaceId, profile.profileId, profile.source.batchId, profile.source.batchName, profile.source.patientId,
        profile.revision, profile.identity.displayName, profile.identity.mrn, JSON.stringify(profile.identity),
        JSON.stringify(profile.demographics), profile.source.hash, JSON.stringify(profile.source.raw),
        JSON.stringify(profile.source.generation), profile.createdAt, profile.updatedAt)
    database.driver.prepare(`INSERT INTO synthetic_patient_profile_revision (
      workspace_id, profile_id, revision, identity_json, demographics_json, created_by_actor_id, created_at
    ) VALUES (?, ?, ?, ?, ?, 'actor-legacy-doctor', ?)`)
      .run(profile.workspaceId, profile.profileId, profile.revision, JSON.stringify(profile.identity),
        JSON.stringify(profile.demographics), profile.createdAt)
    database.driver.prepare(`INSERT INTO synthetic_case_instance (
      workspace_id, case_id, profile_id, profile_revision, revision, case_type, status, active_brief_revision,
      source_hash, visible_history_count, created_by_actor_id, created_at, updated_at
    ) VALUES (?, 'synthetic-legacy', ?, 1, 2, 'new-problem', 'brief-ready', 1, ?, 0, 'actor-legacy-doctor', ?, ?)`)
      .run(context.workspaceId, profile.profileId, 'a'.repeat(64), '2026-08-24T09:00:00+08:00', '2026-08-24T09:00:00+08:00')
    const legacyBrief = JSON.stringify({ chiefComplaint: '发热一天', knownHistorySummary: '既往体健。', openingStatement: '医生，我发热了。', symptomTopics: [{ id: 'onset', name: '起病', answerPoints: ['昨天开始。'] }] })
    database.driver.prepare(`INSERT INTO patient_brief_revision VALUES (?, 'synthetic-legacy', 1, ?, 'legacy-model', 'patient-brief-v1', ?, ?, ?, ?)`)
      .run(context.workspaceId, legacyBrief, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), '2026-08-24T09:00:00+08:00')
    database.driver.prepare(`INSERT INTO consultation_record (
      workspace_id, epoch, record_id, case_id, sequence, question_code, question_text, answer_text, rule_version,
      asked_by_actor_id, asked_by_practitioner_id, recorded_at
    ) VALUES (?, ?, 'legacy-record', 'case-legacy', 1, 'symptom-onset', '什么时候发热？', '昨天傍晚开始。', 1, 'actor-legacy-doctor', 'practitioner-legacy-doctor', ?)`)
      .run(context.workspaceId, context.epoch, '2026-08-24T09:00:00+08:00')
    database.driver.prepare(`INSERT INTO laboratory_request (
      workspace_id, epoch, request_id, case_id, catalog_item_id, reference_json, indication_code,
      service_request_id, execution_task_id, diagnostic_report_id, status, version, authored_by, authored_at, reported_at
    ) VALUES (?, ?, 'laboratory-request-legacy', 'case-legacy', 'lab-cbc', ?, 'fever',
      'service-request-legacy', 'task-legacy', 'diagnostic-report-legacy-2', 'acknowledged', 5,
      'practitioner-legacy-doctor', ?, ?)`)
      .run(context.workspaceId, context.epoch, JSON.stringify({ code: '58410-2', id: 'lab-cbc' }), '2026-08-24T09:00:00+08:00', '2026-08-24T09:10:00+08:00')
    database.driver.prepare(`INSERT INTO laboratory_report_acknowledgement VALUES (
      ?, ?, 'acknowledgement-legacy', 'laboratory-request-legacy', 'diagnostic-report-legacy-2',
      'practitioner-legacy-doctor', 'role-legacy-doctor', ?, 5)`)
      .run(context.workspaceId, context.epoch, '2026-08-24T09:20:00+08:00')
    database.driver.prepare(`INSERT INTO laboratory_report_revision VALUES (
      ?, ?, 'revision-legacy', 'laboratory-request-legacy', 'diagnostic-report-legacy-2',
      'diagnostic-report-legacy-1', 'provenance-legacy', '更正', 'actor-lis-system', ?)`)
      .run(context.workspaceId, context.epoch, '2026-08-24T09:15:00+08:00')
    // 升级时仍在进行中的检验申请：保留状态与服务快照，并继续受“同一服务只能有一条进行中申请”约束。
    database.driver.prepare(`INSERT INTO laboratory_request (
      workspace_id, epoch, request_id, case_id, catalog_item_id, reference_json, indication_code,
      service_request_id, execution_task_id, status, version, authored_by, authored_at, service_snapshot_json
    ) VALUES (?, ?, 'laboratory-request-active', 'case-legacy', 'lab-crp', ?, 'fever',
      'service-request-active', 'task-active', 'issued', 1, 'practitioner-legacy-doctor', ?, ?)`)
      .run(
        context.workspaceId,
        context.epoch,
        JSON.stringify({ code: '1988-5', id: 'lab-crp' }),
        '2026-08-24T09:30:00+08:00',
        JSON.stringify({ id: 'lab-crp', version: 1 }),
      )
    for (const migration of ['0045_patient-persona.sql', '0046_consultation-turn.sql', '0047_clinical-request-kind.sql']) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    expect(applyMigrations(database, legacyMigrationDirectory).applied).toEqual(['0045_patient-persona.sql', '0046_consultation-turn.sql', '0047_clinical-request-kind.sql'])
    expect(database.driver.prepare(`SELECT request_id, request_kind, status, version, diagnostic_report_id, service_snapshot_json FROM laboratory_request WHERE case_id = 'case-legacy' ORDER BY request_id`).all()).toEqual([
      { request_id: 'laboratory-request-active', request_kind: 'laboratory', status: 'issued', version: 1, diagnostic_report_id: null, service_snapshot_json: JSON.stringify({ id: 'lab-crp', version: 1 }) },
      { request_id: 'laboratory-request-legacy', request_kind: 'laboratory', status: 'acknowledged', version: 5, diagnostic_report_id: 'diagnostic-report-legacy-2', service_snapshot_json: null },
    ])
    const insertRequest = (requestId: string, requestKind: string, catalogItemId: string) => database.driver.prepare(`INSERT INTO laboratory_request (
      workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, indication_code,
      service_request_id, execution_task_id, status, version, authored_by, authored_at
    ) VALUES (?, ?, ?, 'case-legacy', ?, ?, 'fever', ?, ?, 'issued', 1, 'practitioner-legacy-doctor', ?)`)
      .run(context.workspaceId, context.epoch, requestId, requestKind, catalogItemId, `service-request-${requestId}`, `task-${requestId}`, '2026-08-24T09:40:00+08:00')
    expect(() => insertRequest('imaging-request-duplicate', 'imaging', 'lab-crp')).toThrow(/UNIQUE constraint failed/)
    expect(database.driver.prepare(`SELECT acknowledgement_id, request_version FROM laboratory_report_acknowledgement WHERE request_id = 'laboratory-request-legacy'`).all()).toEqual([
      { acknowledgement_id: 'acknowledgement-legacy', request_version: 5 },
    ])
    expect(database.driver.prepare(`SELECT revision_id, revision_of_diagnostic_report_id FROM laboratory_report_revision WHERE request_id = 'laboratory-request-legacy'`).all()).toEqual([
      { revision_id: 'revision-legacy', revision_of_diagnostic_report_id: 'diagnostic-report-legacy-1' },
    ])
    expect(() => database.driver.prepare(`UPDATE laboratory_request SET reference_json = NULL WHERE request_id = 'laboratory-request-legacy'`).run())
      .toThrow(/CHECK constraint failed/)
    expect(database.driver.prepare('SELECT content_json FROM patient_persona_revision WHERE case_id = ?').get('synthetic-legacy')).toEqual({ content_json: legacyBrief })
    expect(database.driver.prepare('SELECT active_brief_revision FROM synthetic_case_instance WHERE case_id = ?').get('synthetic-legacy')).toEqual({ active_brief_revision: 1 })
    expect(database.driver.prepare('SELECT sequence, speaker, source, message_text, actor_id, practitioner_id FROM consultation_turn WHERE case_id = ? ORDER BY sequence').all('case-legacy')).toEqual([
      { sequence: 1, speaker: 'doctor', source: 'legacy-question-answer', message_text: '什么时候发热？', actor_id: 'actor-legacy-doctor', practitioner_id: 'practitioner-legacy-doctor' },
      { sequence: 2, speaker: 'patient', source: 'legacy-question-answer', message_text: '昨天傍晚开始。', actor_id: null, practitioner_id: null },
    ])
    expect(database.driver.prepare('SELECT version FROM consultation WHERE case_id = ?').get('case-legacy')).toEqual({ version: 3 })
    for (const migration of ['0048_imaging-case-preparation.sql', '0049_imaging-request.sql', '0050_scenario-generation-job-warning.sql']) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    expect(applyMigrations(database, legacyMigrationDirectory).applied).toEqual(['0048_imaging-case-preparation.sql', '0049_imaging-request.sql', '0050_scenario-generation-job-warning.sql'])
    // 申请类型不在表上枚举：后续类型（例如病理）直接写入，不需要重建申请表和引用它的放射明细表。
    insertRequest('pathology-request-new', 'pathology', 'pathology-breast-consultation')
    expect(database.driver.prepare(`SELECT request_kind FROM laboratory_request WHERE request_id = 'pathology-request-new'`).get())
      .toEqual({ request_kind: 'pathology' })
    // 病理的准备与申请迁移只新增自己的表：含检验与放射数据的旧库升级后，既有申请、确认与修订保持不变。
    for (const migration of ['0051_pathology-case-preparation.sql', '0052_pathology-request.sql']) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    const requestsBefore = database.driver.prepare(`SELECT * FROM laboratory_request ORDER BY request_id`).all()
    expect(applyMigrations(database, legacyMigrationDirectory).applied)
      .toEqual(['0051_pathology-case-preparation.sql', '0052_pathology-request.sql'])
    expect(database.driver.prepare(`SELECT * FROM laboratory_request ORDER BY request_id`).all()).toEqual(requestsBefore)
    expect(database.driver.prepare(`SELECT COUNT(*) AS total FROM laboratory_report_acknowledgement`).get()).toEqual({ total: 1 })
    expect(database.driver.prepare(`SELECT COUNT(*) AS total FROM laboratory_report_revision`).get()).toEqual({ total: 1 })
    database.driver.prepare(`INSERT INTO pathology_request_detail (
      workspace_id, epoch, request_id, exam_code, purpose, source_procedure_reference, source_procedure_json
    ) VALUES (?, ?, 'pathology-request-new', 'breast-slide-consultation', '外院切片复核', 'urn:uuid:procedure-0', ?)`)
      .run(context.workspaceId, context.epoch, JSON.stringify({ code: '392021009', performedAt: '2022-04-01T08:00:00+08:00', sourceReference: 'urn:uuid:procedure-0' }))
    // 病理申请同样受“同一服务只能有一条进行中申请”约束，明细只能引用已有申请。
    expect(() => insertRequest('pathology-request-duplicate', 'pathology', 'pathology-breast-consultation'))
      .toThrow(/UNIQUE constraint failed/)
    expect(() => database.driver.prepare(`INSERT INTO pathology_request_detail (
      workspace_id, epoch, request_id, exam_code, purpose, source_procedure_reference, source_procedure_json
    ) VALUES (?, ?, 'pathology-request-missing', 'breast-slide-consultation', '复核', 'urn:uuid:procedure-0', '{}')`)
      .run(context.workspaceId, context.epoch)).toThrow(/FOREIGN KEY constraint failed/)
    expect(database.driver.pragma('foreign_key_check')).toEqual([])
    expect(database.driver.pragma('integrity_check', { simple: true })).toBe('ok')
    database.close()
  })

  it('requires migrations to be applied explicitly before verified runtime startup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-explicit-migration-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const options = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: `Test-${crypto.randomUUID()}-Aa1!`,
      migrationMode: 'verify' as const,
      trustedOrigins: ['http://localhost'],
    }

    await expect(createClinMeshRuntime(options)).rejects.toThrow('Pending database migrations')
    const unmigrated = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    expect(unmigrated.diagnostics().schemaVersion).toBe(0)
    applyMigrations(unmigrated)
    unmigrated.close()

    const runtime = await createClinMeshRuntime(options)
    expect(runtime.database.diagnostics().schemaVersion).toBe(expectedSchemaVersion())
    await runtime.close()
  })

  it('excludes frozen dialogue wording from the canonical hash while preserving turn metadata', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-dialogue-hash-'))
    temporaryDirectories.push(directory)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'dialogue.sqlite'), migrationMode: 'apply',
      demoPassword: 'Synthetic-Demo-Password-2026!', trustedOrigins: ['http://localhost'],
      syntheaProvider: new StubSyntheaProvider(), patientPersonaModel: 'fake-persona', consultationModel: 'fake-dialogue',
      chatCompletionsProvider: { completeJson: async input => ({
        model: input.model, content: JSON.stringify(input.schemaName === 'patient_persona' ? persona : { reply: '蹲下站起来的时候晕。' }),
      }) },
    })
    try {
      const started = await startConsultationCase(runtime)
      const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const response = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/ask-consultation-question`, {
        method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'hash-test-question', 'x-clinmesh-practitioner-role': 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion, [`Task/${started.doctorTaskId}`]: '1' }, input: { expectedConsultationVersion: 2, message: '什么时候晕？' } }),
      })
      expect(response.status).toBe(200)
      const before = canonicalStateHash(runtime.database)
      runtime.database.driver.prepare("UPDATE consultation_turn SET message_text = '站起来会晕。' WHERE source = 'patient-agent'").run()
      runtime.database.driver.prepare(`UPDATE command_receipt SET response_json = replace(response_json, '蹲下站起来的时候晕。', '站起来会晕。') WHERE operation LIKE 'consultation.%'`).run()
      expect(canonicalStateHash(runtime.database)).toBe(before)
      runtime.database.driver.prepare("UPDATE consultation_turn SET persona_revision = 2 WHERE source = 'patient-agent'").run()
      expect(canonicalStateHash(runtime.database)).not.toBe(before)
    } finally {
      await runtime.close()
    }
  })

  it('restores a consistent backup to a new path while preserving facts and retiring the previous writer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-backup-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'active.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const context = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    const database = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'backup-contract',
      scenarioRunId: 'run-001',
      workspaceName: '合成备份工作区',
    })
    const hashBeforeDomainFacts = canonicalStateHash(database)
    database.driver.prepare(`
      INSERT INTO scenario_definition (
        scenario_id, version, kind, schema_version, clinical_review_json
      ) VALUES (?, ?, ?, ?, ?)
    `).run('backup-contract', '1.0.0', 'candidate', '1', null)
    database.driver.prepare(`
      INSERT INTO scenario_epoch_state (
        workspace_id, epoch, scenario_run_id, scenario_id,
        deterministic_seed, virtual_time, initial_state_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'run-001',
      'backup-contract',
      20260824,
      '2026-08-24T09:00:00+08:00',
      'synthetic-initial-state',
    )
    database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en,
        price_fen, version, active, config_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      'synthetic-service',
      'laboratory',
      'SYN-LAB',
      '合成检验服务',
      'Synthetic laboratory service',
      2500,
      1,
      1,
      '{}',
    )
    expect(canonicalStateHash(database)).not.toBe(hashBeforeDomainFacts)
    const repository = new FhirRepository(database, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    repository.create(context, {
      resourceType: 'Patient',
      id: 'patient-backup',
      name: [{ text: '备份版本' }],
    })
    const expectedHash = canonicalStateHash(database)

    expect(await backupDatabase(database, backupPath)).toMatchObject({
      canonicalStateHash: expectedHash,
      schemaVersion: expectedSchemaVersion(),
    })
    repository.update(context, {
      resourceType: 'Patient',
      id: 'patient-backup',
      name: [{ text: '活动库后续版本' }],
    }, '1')

    expect(await restoreDatabase({
      authorityDatabasePath: databasePath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })).toMatchObject({
      canonicalStateHash: expectedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })

    const restored = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
    expect(new FhirRepository(restored).read(context, 'Patient', 'patient-backup')).toMatchObject({
      meta: { versionId: '1' },
      name: [{ text: '备份版本' }],
    })
    expect(repository.read(context, 'Patient', 'patient-backup')).toMatchObject({
      meta: { versionId: '2' },
      name: [{ text: '活动库后续版本' }],
    })
    restored.close()
    database.close()
  })

  it('rejects a corrupt restore candidate without creating the destination or changing the active database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-corrupt-restore-'))
    temporaryDirectories.push(directory)
    const activePath = join(directory, 'active.sqlite')
    const corruptPath = join(directory, 'corrupt.sqlite')
    const destinationPath = join(directory, 'restored.sqlite')
    const context = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    const database = openClinMeshDatabase({ databasePath: activePath, busyTimeoutMs: 5_000 })
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'restore-failure-contract',
      scenarioRunId: 'run-001',
      workspaceName: '合成恢复失败工作区',
    })
    const repository = new FhirRepository(database)
    repository.create(context, {
      resourceType: 'Patient',
      id: 'patient-active',
      name: [{ text: '活动库合成患者' }],
    })
    await writeFile(corruptPath, 'this is not a SQLite database')

    await expect(restoreDatabase({
      authorityDatabasePath: activePath,
      backupPath: corruptPath,
      busyTimeoutMs: 5_000,
      destinationPath,
      expectedSchemaVersion: 9,
    })).rejects.toThrow()
    expect(existsSync(destinationPath)).toBe(false)
    expect(repository.read(context, 'Patient', 'patient-active')).toMatchObject({
      name: [{ text: '活动库合成患者' }],
    })
    database.close()
  })

  it('enforces foreign keys and bounds competing WAL writers by the configured busy timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-sqlite-contention-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const writerA = openClinMeshDatabase({ databasePath, busyTimeoutMs: 25 })
    applyMigrations(writerA)
    const writerB = openClinMeshDatabase({ databasePath, busyTimeoutMs: 25 })
    const context = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(writerA).install({
      ...context,
      scenarioId: 'sqlite-contention-contract',
      scenarioRunId: 'run-001',
      workspaceName: '合成并发工作区',
    })

    expect(() => writerA.driver.prepare(`
      INSERT INTO workspace_epoch (
        workspace_id, epoch, state, scenario_id, created_at
      ) VALUES ('missing-workspace', 'epoch-invalid', 'active', 'invalid', ?)
    `).run(new Date().toISOString())).toThrow(/FOREIGN KEY constraint failed/)

    writerA.driver.exec('BEGIN IMMEDIATE')
    writerA.driver.prepare(`
      UPDATE workspace SET name = '写入者甲' WHERE workspace_id = ?
    `).run(context.workspaceId)
    const startedAt = performance.now()
    expect(() => writerB.driver.prepare(`
      UPDATE workspace SET name = '写入者乙' WHERE workspace_id = ?
    `).run(context.workspaceId)).toThrow(/database is locked/)
    expect(performance.now() - startedAt).toBeLessThan(500)
    writerA.driver.exec('ROLLBACK')
    expect(writerB.driver.prepare(`
      UPDATE workspace SET name = '写入者乙' WHERE workspace_id = ?
    `).run(context.workspaceId).changes).toBe(1)
    expect(writerB.diagnostics()).toMatchObject({
      busyTimeoutMs: 25,
      foreignKeys: true,
      journalMode: 'wal',
    })
    writerB.close()
    writerA.close()
  })

  it('rebuilds the role queue indexes and preserves indexed query plans', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-index-rebuild-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'clinmesh.sqlite'),
      busyTimeoutMs: 5_000,
    })
    applyMigrations(database)

    const result = rebuildDatabaseIndexes(database)
    expect(result).toMatchObject({ integrity: 'ok' })
    expect(result.indexes).toEqual(expect.arrayContaining([
      'fhir_sp_string_search_idx',
      'outpatient_case_arrival_idx',
      'outpatient_case_status_arrival_idx',
      'outpatient_case_status_updated_idx',
      'charge_record_queue_idx',
    ]))
    const plans = [
      database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT resource_id FROM fhir_sp_string
        WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient'
          AND param = 'name' AND normalized LIKE ?
      `).all('workspace-demo', 'epoch-1', '合成密度%'),
      database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT case_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY arrived_at DESC, case_id LIMIT ? OFFSET ?
      `).all('workspace-demo', 'epoch-1', 20, 0),
      database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT case_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND status = ?
        ORDER BY arrived_at, case_id LIMIT ? OFFSET ?
      `).all('workspace-demo', 'epoch-1', 'awaiting-triage', 20, 0),
      database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT case_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND status = ?
        ORDER BY updated_at, case_id LIMIT ? OFFSET ?
      `).all('workspace-demo', 'epoch-1', 'awaiting-dispense', 20, 0),
      database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT charge_id FROM charge_record
        WHERE workspace_id = ? AND epoch = ? AND category = ? AND status = ?
        ORDER BY created_at, charge_id LIMIT ? OFFSET ?
      `).all('workspace-demo', 'epoch-1', 'laboratory', 'billable', 20, 0),
    ].flat() as Array<{ detail: string }>
    const details = plans.map(plan => plan.detail).join('\n')
    expect(details).toContain('fhir_sp_string_search_idx')
    expect(details).toContain('outpatient_case_arrival_idx')
    expect(details).toContain('outpatient_case_status_arrival_idx')
    expect(details).toContain('outpatient_case_status_updated_idx')
    expect(details).toContain('charge_record_queue_idx')
    database.close()
  })

  it('runs explicit migrate, verify, backup, and restore operations through the CLI contract', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-database-cli-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'active.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const legacyMigrationDirectory = join(directory, 'legacy-migrations')
    await mkdir(legacyMigrationDirectory)
    for (const migration of [
      '0000_foundation.sql',
      '0001_identity.sql',
      '0002_scenario.sql',
      '0003_outpatient-workflow.sql',
      '0004_clinical-signing.sql',
      '0005_partial-dispensing.sql',
      '0006_queue-pagination.sql',
    ]) {
      await copyFile(join(process.cwd(), 'drizzle', migration), join(legacyMigrationDirectory, migration))
    }
    const legacyDatabase = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath })
    applyMigrations(legacyDatabase, legacyMigrationDirectory)
    legacyDatabase.close()

    const migrationResult = z.object({
      applied: z.array(z.string()),
      preMigrationBackup: z.object({
        canonicalStateHash: z.string().regex(/^[a-f0-9]{64}$/),
        path: z.string().min(1),
        schemaVersion: z.literal(7),
      }),
      schemaVersion: z.literal(expectedSchemaVersion()),
    }).parse(await runDatabaseCli([
      'migrate',
      '--database',
      databasePath,
    ], {}))
    expect(migrationResult.applied).toEqual([
      '0007_prescription-review.sql',
      '0008_virtual-patient-intake.sql',
      '0009_consultation-record.sql',
      '0010_consultation-question-backfill.sql',
      '0011_structured-clinical-document.sql',
      '0012_structured-clinical-document-preview-binding.sql',
      '0013_laboratory-request-lifecycle.sql',
      '0014_laboratory-report.sql',
      '0015_laboratory-report-acknowledgement.sql',
      '0016_laboratory-report-revision.sql',
      '0017_diagnosis-draft.sql',
      '0018_prescription-conclusion.sql',
      '0019_outpatient-case-responsibility.sql',
      '0020_scenario-dataset.sql',
      '0021_scenario-generation-job.sql',
      '0022_laboratory-request-repeat.sql',
      '0023_consultation-second-ask.sql',
      '0024_synthetic-patient-profile.sql',
      '0025_reference-data-provenance.sql',
      '0026_profile-mapping-provenance.sql',
      '0027_service-catalog-search.sql',
      '0028_synthea-localization-provenance.sql',
      '0029_synthetic-case.sql',
      '0030_diagnosis-reference-snapshot.sql',
      '0031_prescription-reference-snapshot.sql',
      '0032_laboratory-reference-snapshot.sql',
      '0033_patient-brief.sql',
      '0034_synthetic-case-materialization.sql',
      '0035_investigation-result-snapshot.sql',
      '0036_laboratory-service-publication.sql',
      '0036_retire-scenario-dataset.sql',
      '0037_laboratory-service-snapshot.sql',
      '0037_synthea-translation-warning.sql',
      '0038_diagnosis-confirmation-revision.sql',
      '0038_investigation-evidence-snapshot.sql',
      '0039_agent-capability-grant.sql',
      '0040_synthetic-case-consultation.sql',
      '0041_workspace-actor.sql',
      '0042_command-receipt-role.sql',
      '0043_dsh-agent-integration.sql',
      '0043_investigation-generation-provenance.sql',
      '0044_synthetic-patient-archive.sql',
      '0045_patient-persona.sql',
      '0046_consultation-turn.sql',
      '0047_clinical-request-kind.sql',
      '0048_imaging-case-preparation.sql',
      '0049_imaging-request.sql',
      '0050_scenario-generation-job-warning.sql',
      '0051_pathology-case-preparation.sql',
      '0052_pathology-request.sql',
      '0053_ai-model-binding.sql',
      '0054_consultation-recording.sql',
      '0055_consultation-history-ownership.sql',
      '0056_consultation-recording-control.sql',
      '0057_consultation-history-review.sql',
      '0058_consultation-sign-review.sql',
      '0059_consultation-history-summary.sql',
      '0060_doctor-recommendations.sql',
      '0060_z-recording-branch-staging.sql',
      '0061_clinical-document-history-fields.sql',
      '0061_consultation-recording-sources.sql',
      '0062_consultation-direct-recording.sql',
      '0063_integrated-document-recording.sql',
      '0064_clinical-document-quality.sql',
      '0064_incremental-recording.sql',
      '0065_incremental-recording-context.sql',
      '0066_recording-quality-consolidation.sql',
      '0067_dialogue-reply-attempts.sql',
      '0068_doctor-recommendation-execution.sql',
      '0069_inpatient-admission.sql',
      '0069_registration-numbering.sql',
      '0070_doctor-recommendation-consolidation-stage.sql',
      '0070_inpatient-orders.sql',
      '0071_inpatient-investigations-transfer.sql',
      '0071_model-usage.sql',
      '0071_payment-installments.sql',
      '0072_inpatient-surgery.sql',
      '0072_model-usage-control.sql',
      '0072_payment-history-pagination.sql',
      '0073_inpatient-discharge.sql',
      '0073_model-task-recovery.sql',
      '0074_host-model-waiting.sql',
      '0074_inpatient-record.sql',
      '0075_model-usage-dimensions.sql',
      '0075_payment-refunds.sql',
      '0075_refund-tenders.sql',
      '0076_inpatient-payments.sql',
      '0076_model-usage-retention.sql',
      '0077_inpatient-financial-adjustments.sql',
      '0077_model-usage-token-breakdown.sql',
      '0078_inpatient-material-reservation.sql',
      '0078_model-task-invalid-code.sql',
      '0079_doctor-consideration-disposition.sql',
      '0080_inpatient-record-archive-drg.sql',
      '0081_inpatient-drg-payer-review.sql',
      '0082_practitioner-role-medical-insurance.sql',
      '0090_insurance-benefits.sql',
      '0091_inpatient-insurance-adjustments.sql',
      '0092_authored-case-source.sql',
      '0092_outpatient-investigation-billing.sql',
      '0093_outpatient-investigation-draft-price.sql',
      '0093_synthetic-inpatient-case-materialization.sql',
      '0094_authored-exact-investigation.sql',
      '0095_inpatient-pci-selection.sql',
      '0096_inpatient-drg-followup.sql',
      '0097_model-usage-task-dimensions.sql',
      '0098_inpatient-drg-agent.sql',
      '0099_inpatient-surgery-material-events.sql', '0100_inpatient-drg-review.sql', '0101_inpatient-material-estimate.sql', '0101_shared-payment-collection.sql', '0102_inpatient-payment-collection.sql', '0102_surgery-reservation-completion-policy.sql', '0103_payment-collection-cutover.sql', '0104_inpatient-drg-explanation.sql', '0105_inpatient-material-plan.sql', '0106_inpatient-angiography.sql', '0107_inpatient-independent-review.sql', '0108_inpatient-guideline-advice.sql', '0109_postoperative-material-addendum.sql', '0109_reproductive-history.sql', '0110_multi-charge-payment-preview.sql', '0111_multi-charge-payment-collection.sql', '0112_medication-frequency.sql', '0113_functional-examination.sql', '0114_outpatient-follow-up-source.sql', '0115_clinical-risk-vitals.sql', '0116_guideline-topic-advice.sql', '0117_clinical-quality-override.sql', '0118_item-insurance-coverage.sql', '0119_medication-route.sql', '0120_surgery-notice-and-consent.sql', '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
    ])
    expect(existsSync(migrationResult.preMigrationBackup.path)).toBe(true)
    await expect(runDatabaseCli([
      'verify',
      '--database',
      databasePath,
    ], {})).resolves.toMatchObject({ integrity: 'ok', schemaVersion: expectedSchemaVersion() })
    await expect(runDatabaseCli([
      'backup',
      '--database',
      databasePath,
      '--output',
      backupPath,
    ], {})).resolves.toMatchObject({ integrity: 'ok', schemaVersion: expectedSchemaVersion() })
    await expect(runDatabaseCli([
      'restore',
      '--authority-database',
      databasePath,
      '--backup',
      backupPath,
      '--destination',
      restoredPath,
    ], {})).resolves.toMatchObject({ integrity: 'ok', schemaVersion: expectedSchemaVersion() })
  })

  it('drops the four dead 0043 agent tables on fresh and upgraded databases while keeping canonicalStateHash deterministic across fresh, upgrade, and backup/restore paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-drop-0043-dead-tables-'))
    temporaryDirectories.push(directory)
    const deadTables = [
      'agent_review_decision',
      'agent_proposal',
      'agent_tool_call',
      'agent_page_context',
    ] as const
    const deadIndexes = [
      'agent_page_context_actor_idx',
      'agent_page_context_scope_idx',
    ] as const
    const dropMigration = '0132_drop-dsh-agent-dead-tables.sql'
    const context = { epoch: 'epoch-0043-drop', workspaceId: 'workspace-0043-drop' }
    const fixedTimestamp = '2026-12-07T00:00:00.000Z'

    const schemaObjectRowsSchema = z.array(z.object({ name: z.string() }))

    const querySchemaObjects = (
      database: ReturnType<typeof openClinMeshDatabase>,
      type: 'table' | 'index',
      names: readonly string[],
    ) => schemaObjectRowsSchema.parse(database.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = ? AND name IN (${names.map(() => '?').join(', ')})
      ORDER BY name
    `).all(type, ...names))

    const seedDeterministicFacts = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000043' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, '0043 死表回收确定性验证', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES (?, ?, 'active', 'drop-0043-contract', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES (?, ?, 'run-0043-drop', 'drop-0043-contract', 'active', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 0, ?)
      `).run(context.workspaceId, context.epoch, '0'.repeat(64))
      database.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
        VALUES ('drop-0043-contract', '1.0.0', 'candidate', '1', NULL)
      `).run()
      database.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id,
          deterministic_seed, virtual_time, initial_state_hash
        ) VALUES (?, ?, 'run-0043-drop', 'drop-0043-contract', 20261207, ?, 'synthetic-initial-state')
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      new FhirRepository(database, { now: () => new Date(fixedTimestamp) }).create(context, {
        resourceType: 'Patient',
        id: 'patient-drop-0043',
        name: [{ text: '合成确定性患者' }],
      })
    }

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const legacyMigrationDirectory = join(directory, 'pre-0132-migrations')
    await mkdir(legacyMigrationDirectory)
    const preDropMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < dropMigration)
      .toSorted()
    await Promise.all(preDropMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(legacyMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Fresh database
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(dropMigration)
      expect(querySchemaObjects(freshDb, 'table', deadTables)).toEqual([])
      expect(querySchemaObjects(freshDb, 'index', deadIndexes)).toEqual([])
      expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
      expect(freshDb.diagnostics().integrity).toBe('ok')
      seedDeterministicFacts(freshDb)
      provisionWorkspaceDiagnosticSystemActors(freshDb, { workspaceId: context.workspaceId })
      const freshHash = canonicalStateHash(freshDb)
      expect(applyMigrations(freshDb)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
      expect(canonicalStateHash(freshDb)).toBe(freshHash)
      freshDb.close()

      const reopenedFreshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(reopenedFreshDb)
      expect(canonicalStateHash(reopenedFreshDb)).toBe(freshHash)
      reopenedFreshDb.close()

      // Path 2: Legacy pre-0132 database upgraded to latest (including populated FK chain in dead tables)
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, legacyMigrationDirectory).schemaVersion).toBe(preDropMigrations.length)
      expect(querySchemaObjects(legacyDb, 'table', deadTables).map(row => row.name))
        .toEqual([...deadTables].toSorted())
      seedDeterministicFacts(legacyDb)
      legacyDb.driver.prepare(`
        INSERT INTO agent_page_context (
          workspace_id, epoch, context_id, scope_key, scenario_run_id,
          user_account_id, actor_id, practitioner_role_id, role_code,
          dsh_session_id, client_id, client_revision, view_id, view_revision,
          claim_json, allowed_operation_ids_json, status, issued_at, expires_at
        ) VALUES (?, ?, 'ctx-legacy', 'scope-legacy', 'run-0043-drop',
          'user-legacy', 'actor-legacy', 'role-binding-legacy', 'outpatient-doctor',
          'session-legacy', 'client-legacy', 1, 'view-legacy', '1',
          '{}', '[]', 'active', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      legacyDb.driver.prepare(`
        INSERT INTO agent_tool_call (
          workspace_id, epoch, dsh_session_id, call_id, context_id,
          scenario_run_id, operation_id, status, input_hash, started_at
        ) VALUES (?, ?, 'session-legacy', 'call-legacy', 'ctx-legacy',
          'run-0043-drop', 'outpatient.case.read', 'completed', ?, ?)
      `).run(context.workspaceId, context.epoch, '1'.repeat(64), fixedTimestamp)
      legacyDb.driver.prepare(`
        INSERT INTO agent_proposal (
          workspace_id, epoch, proposal_id, context_id, dsh_session_id,
          call_id, operation_id, plan_hash, proposal_json, status, created_at
        ) VALUES (?, ?, 'proposal-legacy', 'ctx-legacy', 'session-legacy',
          'call-legacy', 'outpatient.case.read', ?, '{}', 'approved', ?)
      `).run(context.workspaceId, context.epoch, '2'.repeat(64), fixedTimestamp)
      legacyDb.driver.prepare(`
        INSERT INTO agent_review_decision (
          workspace_id, epoch, decision_id, proposal_id, human_actor_id, decision, decided_at
        ) VALUES (?, ?, 'decision-legacy', 'proposal-legacy', 'actor-human', 'approved', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)

      const preUpgradeHash = canonicalStateHash(legacyDb)
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [dropMigration, '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      expect(querySchemaObjects(legacyDb, 'table', deadTables)).toEqual([])
      expect(querySchemaObjects(legacyDb, 'index', deadIndexes)).toEqual([])
      expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
      expect(legacyDb.diagnostics().integrity).toBe('ok')
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).not.toBe(preUpgradeHash)
      expect(upgradedHash).toBe(freshHash)
      expect(applyMigrations(legacyDb)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
      expect(canonicalStateHash(legacyDb)).toBe(upgradedHash)

      // Path 3: Backup and restore from the upgraded database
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

      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(querySchemaObjects(restoredDb, 'table', deadTables)).toEqual([])
      expect(querySchemaObjects(restoredDb, 'index', deadIndexes)).toEqual([])
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
      expect(new FhirRepository(restoredDb).read(context, 'Patient', 'patient-drop-0043')).toMatchObject({
        name: [{ text: '合成确定性患者' }],
      })
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('adds grant purpose and nullable agent_grant_id columns with deterministic canonicalStateHash across fresh, upgrade, and backup/restore paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-agent-grant-purpose-'))
    temporaryDirectories.push(directory)
    const migrationFile = '0133_agent-grant-purpose.sql'
    const context = { epoch: 'epoch-grant-purpose', workspaceId: 'workspace-grant-purpose' }
    const fixedTimestamp = '2026-12-07T00:00:00.000Z'
    const expiresAt = '2026-12-07T01:00:00.000Z'
    const grantId = '33333333-3333-4333-8333-333333333333'
    const clientId = '44444444-4444-4444-8444-444444444444'
    const tokenHash = 'a'.repeat(64)
    const catalogHash = 'b'.repeat(64)
    const requestHash = 'c'.repeat(64)
    const historicalAuditHash = canonicalJsonHash({
      actorId: 'actor-legacy-doctor',
      auditId: 'audit-legacy-1',
      operation: 'patient.create-synthetic',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      previousHash: '0'.repeat(64),
      requestHash,
      roleCode: 'outpatient-doctor',
      sequence: 1,
      timestamp: fixedTimestamp,
    })

    const tableColumnSchema = z.array(z.object({
      dflt_value: z.string().nullable(),
      name: z.string(),
      notnull: z.number().int(),
    }))
    const readColumns = (
      database: ReturnType<typeof openClinMeshDatabase>,
      table: 'agent_capability_grant' | 'audit_log' | 'command_receipt',
    ) => tableColumnSchema.parse(database.driver.pragma(`table_info(${table})`))

    const seedCommonFacts = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000133' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, '评测授权迁移确定性验证', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES (?, ?, 'active', 'grant-purpose-contract', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES (?, ?, 'run-grant-purpose', 'grant-purpose-contract', 'active', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code,
          organization_id, location_id, active
        ) VALUES (?, 'practitioner-role-outpatient-doctor', 'practitioner-outpatient-doctor',
          'outpatient-doctor', 'organization-clinmesh', 'location-outpatient-doctor', 1)
      `).run(context.workspaceId)
      database.driver.prepare(`
        INSERT INTO agent_client (
          workspace_id, agent_client_id, actor_id, name, status, created_by_actor_id, created_at
        ) VALUES (?, ?, 'agent-legacy-1', 'Legacy agent', 'active', 'actor-administrator', ?)
      `).run(context.workspaceId, clientId, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO agent_capability_grant (
          workspace_id, epoch, grant_id, token_hash, agent_client_id,
          scenario_run_id, practitioner_role_id, catalog_hash, policy_version,
          expires_at, created_by_actor_id, created_at
        ) VALUES (?, ?, ?, ?, ?, 'run-grant-purpose', 'practitioner-role-outpatient-doctor',
          ?, 1, ?, 'actor-administrator', ?)
      `).run(context.workspaceId, context.epoch, grantId, tokenHash, clientId, catalogHash, expiresAt, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
        VALUES (?, ?, ?, 'patient.search')
      `).run(context.workspaceId, context.epoch, grantId)
      database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 1, ?)
      `).run(context.workspaceId, context.epoch, historicalAuditHash)
      database.driver.prepare(`
        INSERT INTO audit_log (
          workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
          real_timestamp, actor_id, practitioner_id, practitioner_role_id,
          role_code, scenario_run_id, operation, outcome, request_hash
        ) VALUES (?, ?, 'audit-legacy-1', 1, ?, ?, ?, 'actor-legacy-doctor',
          'practitioner-outpatient-doctor', 'practitioner-role-outpatient-doctor',
          'outpatient-doctor', 'run-grant-purpose', 'patient.create-synthetic', 'success', ?)
      `).run(context.workspaceId, context.epoch, '0'.repeat(64), historicalAuditHash, fixedTimestamp, requestHash)
      database.driver.prepare(`
        INSERT INTO command_receipt (
          workspace_id, epoch, actor_id, practitioner_role_id, operation, idempotency_key,
          request_hash, status, response_json, created_at, updated_at
        ) VALUES (?, ?, 'actor-legacy-doctor', 'practitioner-role-outpatient-doctor',
          'patient.create-synthetic', 'legacy-receipt-key-1', ?, 'completed',
          '{"auditId":"audit-legacy-1"}', ?, ?)
      `).run(context.workspaceId, context.epoch, requestHash, fixedTimestamp, fixedTimestamp)
    }

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const legacyMigrationDirectory = join(directory, 'pre-0133-migrations')
    await mkdir(legacyMigrationDirectory)
    const preMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migrationFile)
      .toSorted()
    await Promise.all(preMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(legacyMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Fresh database
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      expect(readColumns(freshDb, 'agent_capability_grant')).toEqual(expect.arrayContaining([
        expect.objectContaining({ dflt_value: "'assist'", name: 'purpose', notnull: 1 }),
      ]))
      expect(readColumns(freshDb, 'command_receipt')).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'agent_grant_id', notnull: 0 }),
      ]))
      expect(readColumns(freshDb, 'audit_log')).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'agent_grant_id', notnull: 0 }),
      ]))
      seedCommonFacts(freshDb)
      provisionWorkspaceDiagnosticSystemActors(freshDb, { workspaceId: context.workspaceId })
      expect(() => freshDb.driver.prepare(`
        UPDATE agent_capability_grant SET purpose = 'invalid' WHERE grant_id = ?
      `).run(grantId)).toThrow(/CHECK constraint failed/)
      const freshHash = canonicalStateHash(freshDb)
      freshDb.close()

      // Path 2: Pre-0133 legacy database upgraded to latest
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, legacyMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      expect(readColumns(legacyDb, 'agent_capability_grant').map(column => column.name)).not.toContain('purpose')
      expect(readColumns(legacyDb, 'command_receipt').map(column => column.name)).not.toContain('agent_grant_id')
      expect(readColumns(legacyDb, 'audit_log').map(column => column.name)).not.toContain('agent_grant_id')
      seedCommonFacts(legacyDb)

      expect(applyMigrations(legacyDb)).toEqual({
        applied: [migrationFile, '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      expect(z.object({ purpose: z.string() }).parse(legacyDb.driver.prepare(`
        SELECT purpose FROM agent_capability_grant WHERE grant_id = ?
      `).get(grantId))).toEqual({ purpose: 'assist' })
      expect(z.object({ agent_grant_id: z.string().nullable() }).parse(legacyDb.driver.prepare(`
        SELECT agent_grant_id FROM command_receipt WHERE idempotency_key = 'legacy-receipt-key-1'
      `).get())).toEqual({ agent_grant_id: null })
      expect(z.object({
        agent_grant_id: z.string().nullable(),
        current_hash: z.string(),
      }).parse(legacyDb.driver.prepare(`
        SELECT agent_grant_id, current_hash FROM audit_log WHERE audit_id = 'audit-legacy-1'
      `).get())).toEqual({
        agent_grant_id: null,
        current_hash: historicalAuditHash,
      })
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Path 3: Backup and restore from upgraded database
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

      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(z.object({ purpose: z.string() }).parse(restoredDb.driver.prepare(`
        SELECT purpose FROM agent_capability_grant WHERE grant_id = ?
      `).get(grantId))).toEqual({ purpose: 'assist' })
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('provisions system actors across fresh, upgraded, and backup/restore paths with deterministic canonicalStateHash', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnostic-system-actors-'))
    temporaryDirectories.push(directory)
    const migrationFile = '0134_diagnostic-system-actors.sql'
    const fixedTimestampA = '2026-12-07T01:00:00.000Z'
    const fixedTimestampB = '2026-12-07T02:00:00.000Z'

    const systemActorRowSchema = z.object({
      actor_id: z.string(),
      created_at: z.string(),
      kind: z.string(),
      status: z.string(),
      workspace_id: z.string(),
    })
    const readSystemActors = (database: ReturnType<typeof openClinMeshDatabase>) => z.array(systemActorRowSchema).parse(
      database.driver.prepare(`
        SELECT workspace_id, actor_id, kind, status, created_at
        FROM workspace_actor
        WHERE kind = 'system'
        ORDER BY workspace_id, actor_id
      `).all(),
    )

    const seedTwoWorkspaces = (database: ReturnType<typeof openClinMeshDatabase>, provisionSystemActors: boolean) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000134' WHERE singleton = 1",
      ).run()
      const workspaces = new WorkspaceRepository(database)
      workspaces.install({
        createdAt: fixedTimestampA,
        epoch: 'epoch-a',
        scenarioId: 'system-actor-contract-a',
        scenarioRunId: 'run-a',
        workspaceId: 'workspace-alpha',
        workspaceName: '系统主体测试空间甲',
      })
      workspaces.install({
        createdAt: fixedTimestampB,
        epoch: 'epoch-b',
        scenarioId: 'system-actor-contract-b',
        scenarioRunId: 'run-b',
        workspaceId: 'workspace-beta',
        workspaceName: '系统主体测试空间乙',
      })
      if (provisionSystemActors) {
        provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: 'workspace-alpha' })
        provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: 'workspace-beta' })
      }
    }

    const expectedActors = [
      { actor_id: 'actor-lis-system', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'actor-pathology-system', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'actor-previsit-intake-system', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'actor-ris-system', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'actor-system-background', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'system:followup', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'system:patient-channel', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'system:simulation-cashier', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'system:simulation-registrar', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'system:simulation-triage', created_at: fixedTimestampA, kind: 'system', status: 'active', workspace_id: 'workspace-alpha' },
      { actor_id: 'actor-lis-system', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'actor-pathology-system', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'actor-previsit-intake-system', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'actor-ris-system', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'actor-system-background', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'system:followup', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'system:patient-channel', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'system:simulation-cashier', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'system:simulation-registrar', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
      { actor_id: 'system:simulation-triage', created_at: fixedTimestampB, kind: 'system', status: 'active', workspace_id: 'workspace-beta' },
    ]

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const preMigrationDirectory = join(directory, 'pre-0134-migrations')
    await mkdir(preMigrationDirectory)
    const preMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migrationFile)
      .toSorted()
    await Promise.all(preMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(preMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Fresh database + reusable provisioning primitive
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      seedTwoWorkspaces(freshDb, true)
      expect(readSystemActors(freshDb)).toEqual(expectedActors)
      const freshHash = canonicalStateHash(freshDb)
      // Re-running the provisioning primitive must be idempotent and leave canonicalStateHash unchanged
      provisionWorkspaceDiagnosticSystemActors(freshDb, { workspaceId: 'workspace-alpha' })
      provisionWorkspaceDiagnosticSystemActors(freshDb, { workspaceId: 'workspace-beta' })
      expect(canonicalStateHash(freshDb)).toBe(freshHash)
      freshDb.close()

      // Path 2: Pre-0134 legacy database upgraded to latest (backfills all existing workspaces)
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      seedTwoWorkspaces(legacyDb, false)
      expect(readSystemActors(legacyDb)).toEqual([])
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [migrationFile, '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      expect(readSystemActors(legacyDb)).toEqual(expectedActors)
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Path 3: Backup and restore from upgraded database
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

      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(readSystemActors(restoredDb)).toEqual(expectedActors)
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('adds immutable workspace.world_mode with CHECK constraint across fresh, upgraded, and backup/restore paths with deterministic canonicalStateHash', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-workspace-world-mode-'))
    temporaryDirectories.push(directory)
    const migrationFile = '0135_workspace-world-mode.sql'
    const fixedTimestampA = '2026-12-08T01:00:00.000Z'
    const fixedTimestampB = '2026-12-08T02:00:00.000Z'

    const seedWorkspaces = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000135' WHERE singleton = 1",
      ).run()
      const workspaces = new WorkspaceRepository(database)
      workspaces.install({
        createdAt: fixedTimestampA,
        epoch: 'epoch-a',
        scenarioId: 'world-mode-contract-a',
        scenarioRunId: 'run-a',
        workspaceId: 'workspace-alpha',
        workspaceName: '世界锁定测试空间甲',
      })
      workspaces.install({
        createdAt: fixedTimestampB,
        epoch: 'epoch-b',
        scenarioId: 'world-mode-contract-b',
        scenarioRunId: 'run-b',
        workspaceId: 'workspace-beta',
        workspaceName: '世界锁定测试空间乙',
      })
      provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: 'workspace-alpha' })
      provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: 'workspace-beta' })
    }

    const expectedWorldModes = [
      { workspaceId: 'workspace-alpha', worldMode: 'sandbox' },
      { workspaceId: 'workspace-beta', worldMode: 'sandbox' },
    ]

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const preMigrationDirectory = join(directory, 'pre-0135-migrations')
    await mkdir(preMigrationDirectory)
    const preMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migrationFile)
      .toSorted()
    await Promise.all(preMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(preMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Fresh database
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      seedWorkspaces(freshDb)

      const freshRepo = new WorkspaceRepository(freshDb)
      expect(freshRepo.listWorkspaceWorldModes()).toEqual(expectedWorldModes)
      expect(freshRepo.getWorkspaceState('workspace-alpha')?.worldMode).toBe('sandbox')
      expect(freshRepo.getWorkspaceState('workspace-beta')?.worldMode).toBe('sandbox')
      expect(() => freshDb.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
        VALUES ('workspace-invalid', '非法世界', NULL, ?, 'invalid-world')
      `).run(fixedTimestampA)).toThrow(/CHECK constraint failed/)
      const freshHash = canonicalStateHash(freshDb)
      freshDb.close()

      // Path 2: Pre-0135 legacy database upgraded to latest
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      const preColumns = z.array(z.object({ name: z.string() })).parse(
        legacyDb.driver.prepare('PRAGMA table_info("workspace")').all(),
      ).map(column => column.name)
      expect(preColumns).not.toContain('world_mode')
      seedWorkspaces(legacyDb)

      expect(applyMigrations(legacyDb)).toEqual({
        applied: [migrationFile, '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      const upgradedRepo = new WorkspaceRepository(legacyDb)
      expect(upgradedRepo.listWorkspaceWorldModes()).toEqual(expectedWorldModes)
      expect(upgradedRepo.getWorkspaceState('workspace-alpha')?.worldMode).toBe('sandbox')
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Path 3: Backup and restore from upgraded database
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

      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(new WorkspaceRepository(restoredDb).listWorkspaceWorldModes()).toEqual(expectedWorldModes)
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('drops the 9 legacy 0054..0066 consultation recording tables while preserving consultation_turn and deterministic canonicalStateHash across fresh, upgraded, and backup/restore paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-drop-legacy-audio-'))
    temporaryDirectories.push(directory)
    const dropMigration = '0136_drop-legacy-audio-tables.sql'
    const retiredTables = [
      'clinical_document_agent_content',
      'consultation_history_addition',
      'consultation_history_addition_batch',
      'consultation_recording',
      'consultation_recording_batch',
      'consultation_recording_candidate_failure',
      'consultation_recording_job',
      'consultation_recording_source',
      'consultation_recording_verification',
    ] as const
    const retiredIndexes = [
      'consultation_recording_batch_case',
      'consultation_recording_job_case_idx',
      'consultation_recording_verification_pending',
    ] as const
    const context = { epoch: 'epoch-0136-drop', workspaceId: 'workspace-0136-drop' }
    const fixedTimestamp = '2026-12-08T04:00:00.000Z'
    const fixedActorContext = JSON.stringify({
      actorId: 'actor-doctor-legacy-audio',
      epoch: context.epoch,
      practitionerRoleId: 'practitioner-role-doctor-legacy-audio',
      roleCode: 'outpatient-doctor',
      workspaceId: context.workspaceId,
    })

    const schemaObjectRowsSchema = z.array(z.object({ name: z.string() }))
    const consultationTurnRowsSchema = z.array(z.object({
      turn_id: z.string(),
      case_id: z.string(),
      sequence: z.number(),
      speaker: z.string(),
      kind: z.string(),
      source: z.string(),
      message_text: z.string(),
      recorded_at: z.string(),
    }))
    const foreignKeyListSchema = z.array(z.object({
      table: z.string(),
      from: z.string(),
      to: z.string(),
    }))

    const querySchemaObjects = (
      database: ReturnType<typeof openClinMeshDatabase>,
      type: 'table' | 'index',
      names: readonly string[],
    ) => schemaObjectRowsSchema.parse(database.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = ? AND name IN (${names.map(() => '?').join(', ')})
      ORDER BY name
    `).all(type, ...names))

    const readConsultationTurns = (database: ReturnType<typeof openClinMeshDatabase>) =>
      consultationTurnRowsSchema.parse(database.driver.prepare(`
        SELECT turn_id, case_id, sequence, speaker, kind, source, message_text, recorded_at
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch))

    const expectedTurns = [
      {
        turn_id: 'turn-0136-1',
        case_id: 'case-0136-drop',
        sequence: 1,
        speaker: 'patient',
        kind: 'text',
        source: 'persona-opening',
        message_text: '医生您好，我最近头晕一周。',
        recorded_at: fixedTimestamp,
      },
      {
        turn_id: 'turn-0136-2',
        case_id: 'case-0136-drop',
        sequence: 2,
        speaker: 'doctor',
        kind: 'text',
        source: 'doctor-typed',
        message_text: '头晕在什么时候更明显？',
        recorded_at: fixedTimestamp,
      },
      {
        turn_id: 'turn-0136-3',
        case_id: 'case-0136-drop',
        sequence: 3,
        speaker: 'patient',
        kind: 'text',
        source: 'patient-agent',
        message_text: '站起来时更明显，夜间也会头晕。',
        recorded_at: fixedTimestamp,
      },
    ]

    const seedDeterministicConsultationFacts = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000136' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, '0136 旧录音表回收确定性验证', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES (?, ?, 'active', 'drop-0136-contract', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES (?, ?, 'run-0136-drop', 'drop-0136-contract', 'active', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 0, ?)
      `).run(context.workspaceId, context.epoch, '0'.repeat(64))
      database.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
        VALUES ('drop-0136-contract', '1.0.0', 'candidate', '1', NULL)
      `).run()
      database.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id,
          deterministic_seed, virtual_time, initial_state_hash
        ) VALUES (?, ?, 'run-0136-drop', 'drop-0136-contract', 20261208, ?, 'synthetic-initial-state')
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: context.workspaceId })
      database.driver.prepare(`
        INSERT INTO outpatient_catalog (
          workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
        ) VALUES (?, ?, 'dept-cardiology-0136', 'department', 'CARD', '心血管内科', 'Cardiology', 0, 1, 1, '{}')
      `).run(context.workspaceId, context.epoch)
      database.driver.prepare(`
        INSERT INTO outpatient_case (
          workspace_id, epoch, case_id, scenario_run_id, patient_id,
          registration_id, encounter_id, account_id, department_id, location_id,
          initial_task_id, status, version, arrived_at, updated_at
        ) VALUES (
          ?, ?, 'case-0136-drop', 'run-0136-drop', 'patient-0136-drop',
          'reg-0136-drop', 'enc-0136-drop', 'acct-0136-drop', 'dept-cardiology-0136', 'loc-0136-drop',
          'task-0136-drop', 'first-visit', 1, ?, ?
        )
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      if (database.driver.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'care_team_assignment'",
      ).get() !== undefined) {
        database.driver.prepare(`
          INSERT INTO care_team_assignment (
            workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id,
            status, readonly_until, source_kind, source_reference,
            transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
          ) VALUES (
            ?, ?, 'cta-backfill-op-pool-case-0136-drop', 'patient-0136-drop', 'outpatient', 'case-0136-drop',
            'unit-pool', 'dept-cardiology-0136', NULL, NULL,
            'active', NULL, 'registration', 'Registration/reg-0136-drop',
            NULL, 'actor-system-background', ?, NULL
          )
        `).run(context.workspaceId, context.epoch, fixedTimestamp)
      }
      database.driver.prepare(`
        INSERT INTO consultation (workspace_id, epoch, case_id, version)
        VALUES (?, ?, 'case-0136-drop', 3)
      `).run(context.workspaceId, context.epoch)
      const insertTurn = database.driver.prepare(`
        INSERT INTO consultation_turn (
          workspace_id, epoch, turn_id, case_id, sequence,
          speaker, kind, source, message_text, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const turn of expectedTurns) {
        insertTurn.run(
          context.workspaceId, context.epoch, turn.turn_id, turn.case_id, turn.sequence,
          turn.speaker, turn.kind, turn.source, turn.message_text, turn.recorded_at,
        )
      }
      new FhirRepository(database, { now: () => new Date(fixedTimestamp) }).create(context, {
        resourceType: 'Patient',
        id: 'patient-0136-drop',
        name: [{ text: '合成旧录音回收患者' }],
      })
    }

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const preMigrationDirectory = join(directory, 'pre-0136-migrations')
    await mkdir(preMigrationDirectory)
    const preDropMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < dropMigration)
      .toSorted()
    await Promise.all(preDropMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(preMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Brand-new database
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(dropMigration)
      expect(querySchemaObjects(freshDb, 'table', retiredTables)).toEqual([])
      expect(querySchemaObjects(freshDb, 'index', retiredIndexes)).toEqual([])
      expect(foreignKeyListSchema.parse(freshDb.driver.pragma('foreign_key_list("consultation_turn")')).map(fk => fk.table))
        .toEqual(['consultation', 'consultation', 'consultation'])
      expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
      expect(freshDb.diagnostics().integrity).toBe('ok')
      seedDeterministicConsultationFacts(freshDb)
      expect(readConsultationTurns(freshDb)).toEqual(expectedTurns)
      const freshHash = canonicalStateHash(freshDb)
      expect(applyMigrations(freshDb)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
      expect(canonicalStateHash(freshDb)).toBe(freshHash)
      freshDb.close()

      // Path 2: Legacy pre-0136 database upgraded to latest (with populated FK chains in all 9 legacy audio tables)
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preDropMigrations.length)
      expect(querySchemaObjects(legacyDb, 'table', retiredTables).map(row => row.name))
        .toEqual([...retiredTables].toSorted())
      seedDeterministicConsultationFacts(legacyDb)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording (workspace_id, epoch, case_id, version, paused, start_sequence, actor_context_json)
        VALUES (?, ?, 'case-0136-drop', 1, 0, 2, ?)
      `).run(context.workspaceId, context.epoch, fixedActorContext)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording_source (
          workspace_id, epoch, case_id, source_id, source_kind, message_text, sequence, recorded_at, metadata_json, saved_at
        ) VALUES (?, ?, 'case-0136-drop', 'source-0136-1', 'patient', '站起来时更明显。', 1, ?, '{}', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording_batch (
          workspace_id, epoch, case_id, batch_id, snapshot_json, created_at, completed_at, timings_json
        ) VALUES (?, ?, 'case-0136-drop', 'batch-0136-1', '{}', ?, ?, '{}')
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_history_addition (
          workspace_id, epoch, case_id, addition_id, source_turn_id, field, quote, relation, status
        ) VALUES (?, ?, 'case-0136-drop', 'add-0136-1', 'source-0136-1', 'historyOfPresentIllness', '站起来时更明显。', 'addition', 'applied')
      `).run(context.workspaceId, context.epoch)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording_job (
          workspace_id, epoch, case_id, turn_id, encounter_id, actor_context_json, status, generation, scheduled, result, lane
        ) VALUES (?, ?, 'case-0136-drop', 'source-0136-1', 'enc-0136-drop', ?, 'completed', 1, 1, 'recorded', 'realtime')
      `).run(context.workspaceId, context.epoch, fixedActorContext)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording_candidate_failure (
          workspace_id, epoch, batch_id, candidate_id, source_ids_json, reason
        ) VALUES (?, ?, 'batch-0136-1', 'cand-0136-1', '["source-0136-1"]', 'citation')
      `).run(context.workspaceId, context.epoch)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_recording_verification (
          workspace_id, epoch, case_id, addition_id, batch_id, content_hash, actor_context_json, status, retired_status
        ) VALUES (?, ?, 'case-0136-drop', 'add-0136-1', 'batch-0136-1', ?, ?, 'stale', 'pending')
      `).run(context.workspaceId, context.epoch, '3'.repeat(64), fixedActorContext)
      legacyDb.driver.prepare(`
        INSERT INTO consultation_history_addition_batch (
          workspace_id, epoch, case_id, addition_id, batch_id
        ) VALUES (?, ?, 'case-0136-drop', 'add-0136-1', 'batch-0136-1')
      `).run(context.workspaceId, context.epoch)
      legacyDb.driver.prepare(`
        INSERT INTO clinical_document_agent_content (workspace_id, epoch, case_id, fragments_json)
        VALUES (?, ?, 'case-0136-drop', '[]')
      `).run(context.workspaceId, context.epoch)

      const preUpgradeHash = canonicalStateHash(legacyDb)
      expect(preUpgradeHash).not.toBe(freshHash)
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [dropMigration, '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
        schemaVersion: expectedSchemaVersion(),
      })
      expect(querySchemaObjects(legacyDb, 'table', retiredTables)).toEqual([])
      expect(querySchemaObjects(legacyDb, 'index', retiredIndexes)).toEqual([])
      expect(legacyDb.diagnostics().foreignKeys).toBe(true)
      expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
      expect(legacyDb.diagnostics().integrity).toBe('ok')
      expect(readConsultationTurns(legacyDb)).toEqual(expectedTurns)
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)
      expect(applyMigrations(legacyDb)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
      expect(canonicalStateHash(legacyDb)).toBe(upgradedHash)

      // Path 3: Backup and restore from upgraded database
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

      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(querySchemaObjects(restoredDb, 'table', retiredTables)).toEqual([])
      expect(querySchemaObjects(restoredDb, 'index', retiredIndexes)).toEqual([])
      expect(readConsultationTurns(restoredDb)).toEqual(expectedTurns)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('adds fhir_resource.source_module without SQLite triggers and keeps canonicalStateHash deterministic across fresh, upgraded, and backup/restore paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fhir-source-module-'))
    temporaryDirectories.push(directory)
    const migrationFile = '0138_fhir-resource-source-module.sql'
    const context = { epoch: 'epoch-0138', workspaceId: 'workspace-0138' }
    const fixedTimestamp = '2026-12-08T05:00:00.000Z'

    const tableInfoSchema = z.array(z.object({
      dflt_value: z.string().nullable(),
      name: z.string(),
      notnull: z.number(),
      type: z.string(),
    }))
    const triggerRowsSchema = z.array(z.object({ name: z.string() }))

    const seedDeterministicWorkspaceAndResources = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000138' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, '0138 FHIR source_module 确定性验证', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES (?, ?, 'active', 'fhir-guard-0138', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES (?, ?, 'run-0138', 'fhir-guard-0138', 'active', ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 0, ?)
      `).run(context.workspaceId, context.epoch, '0'.repeat(64))
      database.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
        VALUES ('fhir-guard-0138', '1.0.0', 'candidate', '1', NULL)
      `).run()
      database.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id,
          deterministic_seed, virtual_time, initial_state_hash
        ) VALUES (?, ?, 'run-0138', 'fhir-guard-0138', 20261208, ?, 'synthetic-initial-state')
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      provisionWorkspaceDiagnosticSystemActors(database, { workspaceId: context.workspaceId })
      const repo = new FhirRepository(database, { now: () => new Date(fixedTimestamp) })
      repo.create(context, {
        resourceType: 'Patient',
        id: 'patient-0138',
        name: [{ text: '合成存量归属患者' }],
      })
      repo.create(context, {
        resourceType: 'ChargeItem',
        id: 'charge-0138',
        status: 'billable',
        code: { text: '挂号费' },
        subject: { reference: 'Patient/patient-0138' },
      })
    }

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const preMigrationDirectory = join(directory, 'pre-0138-migrations')
    const upTo0138Directory = join(directory, 'up-to-0138-migrations')
    await mkdir(preMigrationDirectory)
    await mkdir(upTo0138Directory)
    const allMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file))
      .toSorted()
    const preMigrations = allMigrations.filter(file => file < migrationFile)
    const upTo0138Migrations = allMigrations.filter(file => file <= migrationFile)
    await Promise.all([
      ...preMigrations.map(file => copyFile(
        join(process.cwd(), 'drizzle', file),
        join(preMigrationDirectory, file),
      )),
      ...upTo0138Migrations.map(file => copyFile(
        join(process.cwd(), 'drizzle', file),
        join(upTo0138Directory, file),
      )),
    ])

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Brand-new database
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      const freshCols = tableInfoSchema.parse(freshDb.driver.pragma('table_info("fhir_resource")'))
      expect(freshCols.find(col => col.name === 'source_module')).toEqual({
        dflt_value: "'legacy'",
        name: 'source_module',
        notnull: 1,
        type: 'TEXT',
      })
      expect(triggerRowsSchema.parse(freshDb.driver.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'fhir_resource'",
      ).all())).toEqual([])
      seedDeterministicWorkspaceAndResources(freshDb)
      const freshHash = canonicalStateHash(freshDb)
      expect(applyMigrations(freshDb)).toEqual({ applied: [], schemaVersion: expectedSchemaVersion() })
      expect(canonicalStateHash(freshDb)).toBe(freshHash)
      freshDb.close()

      // Path 2: Legacy pre-0138 database upgraded through 0138 and then to latest
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      const preCols = tableInfoSchema.parse(legacyDb.driver.pragma('table_info("fhir_resource")'))
      expect(preCols.some(col => col.name === 'source_module')).toBe(false)
      seedDeterministicWorkspaceAndResources(legacyDb)
      const preUpgradeHash = canonicalStateHash(legacyDb)
      expect(applyMigrations(legacyDb, upTo0138Directory)).toEqual({
        applied: [migrationFile],
        schemaVersion: upTo0138Migrations.length,
      })
      expect(canonicalStateHash(legacyDb)).toBe(preUpgradeHash)
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [
          '0139_hospital-concept-mapping.sql',
          '0140_outpatient-intake-and-payment-policies.sql',
          '0141_inbound-reliability-and-system-background.sql',
          '0142_external-report-receipt-and-finding-link.sql',
          '0143_launch-ticket-jti.sql',
          '0144_inbound-processed-message.sql',
          '0145_command-delegation-columns.sql',
          '0146_practitioner-role-followup-nurse.sql',
          '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
        ],
        schemaVersion: expectedSchemaVersion(),
      })
      const postCols = tableInfoSchema.parse(legacyDb.driver.pragma('table_info("fhir_resource")'))
      expect(postCols.some(col => col.name === 'source_module')).toBe(true)
      expect(triggerRowsSchema.parse(legacyDb.driver.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'fhir_resource'",
      ).all())).toEqual([])
      const upgradedRepo = new FhirRepository(legacyDb, { now: () => new Date(fixedTimestamp) })
      expect(upgradedRepo.readSourceModule(context, 'Patient', 'patient-0138')).toBe('legacy')
      expect(upgradedRepo.readSourceModule(context, 'ChargeItem', 'charge-0138')).toBe('legacy')
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Post-upgrade guard: unauthorized module cannot claim legacy ChargeItem, authorized billing safely claims it
      const existingCharge = upgradedRepo.read(context, 'ChargeItem', 'charge-0138')
      expect(() => upgradedRepo.forModule('drg-cn').update(context, { ...existingCharge, status: 'billed' }, '1'))
        .toThrowError(/not authorized to claim legacy ChargeItem\/charge-0138/)
      expect(canonicalStateHash(legacyDb)).toBe(upgradedHash)
      upgradedRepo.forModule('billing').update(context, { ...existingCharge, status: 'billed' }, '1')
      expect(upgradedRepo.readSourceModule(context, 'ChargeItem', 'charge-0138')).toBe('billing')
      const claimedHash = canonicalStateHash(legacyDb)
      expect(claimedHash).not.toBe(upgradedHash)

      // Path 3: Backup and restore from upgraded database (preserves source_module & canonicalStateHash)
      expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
        canonicalStateHash: claimedHash,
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
        canonicalStateHash: claimedHash,
        integrity: 'ok',
        schemaVersion: expectedSchemaVersion(),
      })
      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      const restoredRepo = new FhirRepository(restoredDb, { now: () => new Date(fixedTimestamp) })
      expect(restoredRepo.readSourceModule(context, 'ChargeItem', 'charge-0138')).toBe('billing')
      expect(restoredRepo.readSourceModule(context, 'Patient', 'patient-0138')).toBe('legacy')
      expect(canonicalStateHash(restoredDb)).toBe(claimedHash)
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('creates hospital_concept_mapping with verbatim CHECK/UNIQUE constraints and deterministic canonicalStateHash across fresh, upgraded, and backup/restore paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-hospital-concept-mapping-'))
    temporaryDirectories.push(directory)
    const migrationFile = '0139_hospital-concept-mapping.sql'
    const context = { epoch: 'epoch-0139-map', workspaceId: 'workspace-0139-map' }
    const fixedTimestamp = '2026-12-08T05:00:00.000Z'

    const seedBaseAndMappings = (database: ReturnType<typeof openClinMeshDatabase>, withMappings: boolean) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000139' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
        VALUES (?, '0139 术语映射确定性验证', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
        VALUES (?, ?, 'active', 'mapping-0139-contract', ?, ?)
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES (?, 'actor-proposer-1', 'agent', 'active', ?),
               (?, 'actor-reviewer-1', 'human', 'active', ?),
               (?, 'actor-system-background', 'system', 'active', ?),
               (?, 'actor-clinician-assistant', 'agent', 'active', ?)
      `).run(
        context.workspaceId, fixedTimestamp,
        context.workspaceId, fixedTimestamp,
        context.workspaceId, fixedTimestamp,
        context.workspaceId, fixedTimestamp,
      )
      if (!withMappings) return
      database.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind, created_at, updated_at
        ) VALUES
          (?, ?, 'map-0139-v1', 'hosp-0139', 'diagnosis',
           'urn:hosp:0139', 'HOSP-DX-1', '院内冠心病编码', 'coronary-artery-disease',
           'exact', 'deprecated', 'rev-admin-1', 'actor-reviewer-1', 'actor-proposer-1',
           '1.0.0', '2026-08-01', NULL,
           '2026-08-01T01:00:00.000Z', NULL, '2026-08-10T01:00:00.000Z', '旧版作废', 'agent-proposal', ?, ?),
          (?, ?, 'map-0139-v2', 'hosp-0139', 'diagnosis',
           'urn:hosp:0139', 'HOSP-DX-1', '院内冠心病编码', 'coronary-artery-disease',
           'exact', 'approved', 'rev-admin-1', 'actor-reviewer-1', 'actor-proposer-1',
           '2.0.0', '2026-08-10', 'map-0139-v1',
           '2026-08-10T01:00:00.000Z', NULL, NULL, '改版生效', 'agent-proposal', ?, ?)
      `).run(
        context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp,
        context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp,
      )
    }

    const freshPath = join(directory, 'fresh.sqlite')
    const legacyPath = join(directory, 'legacy.sqlite')
    const backupPath = join(directory, 'backup.sqlite')
    const restoredPath = join(directory, 'restored.sqlite')
    const preMigrationDirectory = join(directory, 'pre-0139-migrations')
    await mkdir(preMigrationDirectory)
    const preMigrations = (await readdir(join(process.cwd(), 'drizzle')))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < migrationFile)
      .toSorted()
    await Promise.all(preMigrations.map(file => copyFile(
      join(process.cwd(), 'drizzle', file),
      join(preMigrationDirectory, file),
    )))

    const opened: Array<ReturnType<typeof openClinMeshDatabase>> = []
    try {
      // Path 1: Brand-new database + direct SQLite CHECK/UNIQUE constraint checks
      const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
      opened.push(freshDb)
      const freshMigration = applyMigrations(freshDb)
      expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
      expect(freshMigration.applied).toContain(migrationFile)
      seedBaseAndMappings(freshDb, true)
      seedPatientChannelPrincipals(freshDb)

      // Self-review CHECK constraint rejected at SQLite level
      expect(() => freshDb.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind, created_at, updated_at
        ) VALUES (
          ?, ?, 'map-self-review', 'hosp-0139', 'diagnosis',
          'urn:hosp:0139', 'HOSP-SELF', '自审测试', 'coronary-artery-disease',
          'exact', 'approved', 'rev-self', 'actor-reviewer-1', 'actor-reviewer-1',
          '1.0.0', '2026-08-01', NULL,
          '2026-08-01T01:00:00.000Z', NULL, NULL, NULL, 'manual', ?, ?
        )
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)).toThrow(/CHECK constraint failed/)

      // reviewed forbidden for manual / agent-proposal
      expect(() => freshDb.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind, created_at, updated_at
        ) VALUES (
          ?, ?, 'map-reviewed-manual', 'hosp-0139', 'diagnosis',
          'urn:hosp:0139', 'HOSP-REV', '非法reviewed', 'coronary-artery-disease',
          'exact', 'reviewed', 'rev-1', 'actor-reviewer-1', 'actor-proposer-1',
          '1.0.0', '2026-08-01', NULL,
          NULL, NULL, NULL, NULL, 'manual', ?, ?
        )
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)).toThrow(/CHECK constraint failed/)

      // Duplicate approved row for same mapping key rejected by partial UNIQUE index
      expect(() => freshDb.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind, created_at, updated_at
        ) VALUES (
          ?, ?, 'map-dup-approved', 'hosp-0139', 'diagnosis',
          'urn:hosp:0139', 'HOSP-DX-1', '重复批准', 'coronary-artery-disease',
          'exact', 'approved', 'rev-admin-1', 'actor-reviewer-1', 'actor-proposer-1',
          '3.0.0', '2026-08-15', NULL,
          '2026-08-15T01:00:00.000Z', NULL, NULL, NULL, 'agent-proposal', ?, ?
        )
      `).run(context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp)).toThrow(/UNIQUE constraint failed/)

      const freshHash = canonicalStateHash(freshDb)
      expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
      freshDb.close()

      // Path 2: Pre-0139 database upgraded to latest and populated identically
      const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
      opened.push(legacyDb)
      expect(applyMigrations(legacyDb, preMigrationDirectory).schemaVersion).toBe(preMigrations.length)
      seedBaseAndMappings(legacyDb, false)
      expect(applyMigrations(legacyDb)).toEqual({
        applied: [
          migrationFile,
          '0140_outpatient-intake-and-payment-policies.sql',
          '0141_inbound-reliability-and-system-background.sql',
          '0142_external-report-receipt-and-finding-link.sql',
          '0143_launch-ticket-jti.sql',
          '0144_inbound-processed-message.sql',
          '0145_command-delegation-columns.sql',
          '0146_practitioner-role-followup-nurse.sql',
          '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
        ],
        schemaVersion: expectedSchemaVersion(),
      })
      legacyDb.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind, created_at, updated_at
        ) VALUES
          (?, ?, 'map-0139-v1', 'hosp-0139', 'diagnosis',
           'urn:hosp:0139', 'HOSP-DX-1', '院内冠心病编码', 'coronary-artery-disease',
           'exact', 'deprecated', 'rev-admin-1', 'actor-reviewer-1', 'actor-proposer-1',
           '1.0.0', '2026-08-01', NULL,
           '2026-08-01T01:00:00.000Z', NULL, '2026-08-10T01:00:00.000Z', '旧版作废', 'agent-proposal', ?, ?),
          (?, ?, 'map-0139-v2', 'hosp-0139', 'diagnosis',
           'urn:hosp:0139', 'HOSP-DX-1', '院内冠心病编码', 'coronary-artery-disease',
           'exact', 'approved', 'rev-admin-1', 'actor-reviewer-1', 'actor-proposer-1',
           '2.0.0', '2026-08-10', 'map-0139-v1',
           '2026-08-10T01:00:00.000Z', NULL, NULL, '改版生效', 'agent-proposal', ?, ?)
      `).run(
        context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp,
        context.workspaceId, context.epoch, fixedTimestamp, fixedTimestamp,
      )
      const upgradedHash = canonicalStateHash(legacyDb)
      expect(upgradedHash).toBe(freshHash)

      // Path 3: Backup and restore from upgraded database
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
      const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
      opened.push(restoredDb)
      expect(canonicalStateHash(restoredDb)).toBe(freshHash)
      expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
    } finally {
      for (const db of opened) {
        if (db.driver.open) db.close()
      }
    }
  })

  it('idempotently backfills the 5 mild-observation diagnosis codes into persisted workspaces on restart without bumping existing versions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-mild-dx-backfill-'))
    const databasePath = join(directory, 'clinmesh.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`
    const expectedCodes = ['Z03.9', 'Z71.1', 'Z71.9', 'R05', 'R51']
    let firstRuntime: Awaited<ReturnType<typeof createClinMeshRuntime>> | undefined
    let secondRuntime: Awaited<ReturnType<typeof createClinMeshRuntime>> | undefined
    let thirdRuntime: Awaited<ReturnType<typeof createClinMeshRuntime>> | undefined
    try {
      const runtimeOptions = {
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath,
        demoPassword: password,
        migrationMode: 'apply' as const,
        trustedOrigins: ['http://localhost'],
      }
      firstRuntime = await createClinMeshRuntime(runtimeOptions)
      // 新库默认已包含 5 项观察／症状诊断码
      const initialCodes = (firstRuntime.database.driver.prepare(
        `SELECT code FROM diagnosis_catalog WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND active = 1`,
      ).all() as Array<{ code: string }>).map(row => row.code)
      for (const code of expectedCodes) {
        expect(initialCodes).toContain(code)
      }
      // 模拟升级前既有持久化 .data/ 库：删去这 5 个诊断码并记录已有条目的版本号
      firstRuntime.database.driver.prepare(
        `DELETE FROM diagnosis_catalog WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND code IN ('Z03.9', 'Z71.1', 'Z71.9', 'R05', 'R51')`,
      ).run()
      const existingBefore = firstRuntime.database.driver.prepare(
        `SELECT item_id, version FROM diagnosis_catalog WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' ORDER BY item_id`,
      ).all() as Array<{ item_id: string; version: number }>
      await firstRuntime.close()
      firstRuntime = undefined

      // 重启挂载既有数据库：幂等就地补齐 5 项诊断码，不重置世代且不递增既有条目版本
      secondRuntime = await createClinMeshRuntime(runtimeOptions)
      const doctorCookie = await signIn(secondRuntime, 'doctor@demo.clinmesh.local', password)
      const catalogRes = await secondRuntime.app.request('/api/his/v1/catalogs/clinical', {
        headers: { cookie: doctorCookie },
      })
      expect(catalogRes.status).toBe(200)
      const catalog = (await catalogRes.json()) as { diagnoses: Array<{ code: string; nameZh: string }> }
      for (const code of expectedCodes) {
        expect(catalog.diagnoses.some(item => item.code === code), `missing code ${code}`).toBe(true)
      }
      const existingAfter = secondRuntime.database.driver.prepare(
        `SELECT item_id, version FROM diagnosis_catalog WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND item_id IN (${existingBefore.map(() => '?').join(',')}) ORDER BY item_id`,
      ).all(...existingBefore.map(row => row.item_id)) as Array<{ item_id: string; version: number }>
      expect(existingAfter).toEqual(existingBefore)
      await secondRuntime.close()
      secondRuntime = undefined

      // 再次重启保持完全幂等
      thirdRuntime = await createClinMeshRuntime(runtimeOptions)
      const countAfterSecondRestart = (thirdRuntime.database.driver.prepare(
        `SELECT COUNT(*) AS cnt FROM diagnosis_catalog WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND code IN ('Z03.9', 'Z71.1', 'Z71.9', 'R05', 'R51')`,
      ).get() as { cnt: number }).cnt
      expect(countAfterSecondRestart).toBe(5)
    } finally {
      await thirdRuntime?.close()
      await secondRuntime?.close()
      await firstRuntime?.close()
      await rm(directory, { force: true, recursive: true })
    }
  })
})
