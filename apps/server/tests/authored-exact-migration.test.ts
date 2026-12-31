import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { investigationResultSnapshotSchema, scenarioGenerationRequestSchema } from '@clinmesh/contracts/scenario'
import { openClinMeshDatabase, applyMigrations } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { SyntheticPatientProfileRepository } from '../src/infrastructure/sqlite/synthetic-patient-profile-repository.ts'
import { SyntheticCaseRepository } from '../src/infrastructure/sqlite/synthetic-case-repository.ts'
import { InvestigationResultRepository } from '../src/infrastructure/sqlite/investigation-result-repository.ts'
import { createSyntheticPatientProfiles } from '../src/modules/case-simulation/index.ts'
import { compileSyntheaIndexCase } from '../src/modules/case-simulation/index.ts'
import { StubSyntheaProvider } from './fixtures/consultation.ts'

it('作者精确结果迁移保留非空旧快照及来源外键，并允许无模型的通用Case Truth来源', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-authored-exact-migration-'))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  try {
    const migrations = join(directory, 'migrations')
    await mkdir(migrations)
    const files = (await readdir('drizzle')).filter(file => file.endsWith('.sql') && file < '0094_authored-exact-investigation.sql')
    await Promise.all(files.map(file => copyFile(join('drizzle', file), join(migrations, file))))
    applyMigrations(database, migrations)
    const workspaceId = 'workspace-migration'
    new WorkspaceRepository(database).install({ workspaceId, epoch: 'epoch-1', scenarioRunId: 'run-1', scenarioId: 'synthetic', workspaceName: '合成迁移医院' })
    const sources = (await new StubSyntheaProvider().generate()).sources
    const profile = createSyntheticPatientProfiles({ batchId: 'synthetic-migration', batchName: '合成迁移病例', createdAt: '2026-06-01T00:00:00Z', workspaceId, sources,
      request: scenarioGenerationRequestSchema.parse({ providerId: 'synthea', moduleMode: 'all', name: '合成迁移病例', modules: [],
        population: { count: 1, age: { minimum: 50, maximum: 70 }, gender: 'any' },
        seeds: { population: 1, clinical: 1 }, timeRange: { start: '2020-01-01', end: '2026-06-01' }, timeZone: 'Asia/Shanghai' }),
    })[0]!
    new SyntheticPatientProfileRepository(database).createBatch([profile], 'synthetic-admin')
    const syntheticCase = new SyntheticCaseRepository(database).createFromProfile({ actorId: 'synthetic-admin', profile, compiled: compileSyntheaIndexCase(sources[0]!.raw) })
    const snapshots = new InvestigationResultRepository(database)
    const old = snapshots.createOrGet(investigationResultSnapshotSchema.parse({
      workspaceId, snapshotId: 'legacy-exact', caseId: syntheticCase.caseId, catalogItemId: 'synthetic-wbc',
      requestedConcept: { id: 'synthetic:loinc:6690-2', system: 'http://loinc.org', code: '6690-2', display: '白细胞计数', version: 'synthetic', sourceLocator: 'synthetic:migration' },
      content: { conclusion: '合成旧精确结果', results: [{ code: '6690-2', display: '白细胞计数', value: 6.2,
        unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10*9/L' }, referenceRange: { low: 3.5, high: 9.5, text: '3.5-9.5' }, interpretation: 'normal' }] },
      source: 'synthea-exact', model: null, promptHash: null, promptVersion: null,
      inputHash: '1'.repeat(64), outputHash: '2'.repeat(64), createdAt: '2026-06-01T00:00:00Z',
    }))
    expect(applyMigrations(database).applied).toEqual(['0094_authored-exact-investigation.sql', '0095_inpatient-pci-selection.sql', '0096_inpatient-drg-followup.sql', '0097_model-usage-task-dimensions.sql', '0098_inpatient-drg-agent.sql', '0099_inpatient-surgery-material-events.sql', '0100_inpatient-drg-review.sql', '0101_inpatient-material-estimate.sql', '0101_shared-payment-collection.sql', '0102_inpatient-payment-collection.sql', '0102_surgery-reservation-completion-policy.sql', '0103_payment-collection-cutover.sql', '0104_inpatient-drg-explanation.sql', '0105_inpatient-material-plan.sql', '0106_inpatient-angiography.sql', '0107_inpatient-independent-review.sql', '0108_inpatient-guideline-advice.sql', '0109_postoperative-material-addendum.sql', '0109_reproductive-history.sql', '0110_multi-charge-payment-preview.sql', '0111_multi-charge-payment-collection.sql', '0112_medication-frequency.sql', '0113_functional-examination.sql', '0114_outpatient-follow-up-source.sql', '0115_clinical-risk-vitals.sql', '0116_guideline-topic-advice.sql', '0117_clinical-quality-override.sql', '0118_item-insurance-coverage.sql', '0119_medication-route.sql', '0120_surgery-notice-and-consent.sql', '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    expect(snapshots.getById(workspaceId, old.snapshotId)).toEqual(old)
    const authored = snapshots.createOrGet({ ...old, source: 'case-truth-exact', snapshotId: 'authored-exact', inputHash: '3'.repeat(64) })
    expect(authored).toMatchObject({ source: 'case-truth-exact', model: null, promptHash: null, promptVersion: null })
    expect(database.driver.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(database.driver.pragma('foreign_key_check')).toEqual([])
    expect(database.driver.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(database.driver.pragma('foreign_key_list(laboratory_request)')).toContainEqual(expect.objectContaining({ table: 'investigation_result_snapshot' }))
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
