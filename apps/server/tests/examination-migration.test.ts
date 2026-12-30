import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'

it('功能检查重建迁移保留旧费用、精确预览和收费归属并允许 examination', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-examination-migration-'))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  const migration = '0113_functional-examination.sql'
  const thyroidMigration = '0147_thyroid-neck-examination.sql'
  try {
    const migrations = join(directory, 'migrations')
    await mkdir(migrations)
    await Promise.all(
      (await readdir('drizzle'))
        .filter((file) => file.endsWith('.sql') && file < migration)
        .map((file) => copyFile(join('drizzle', file), join(migrations, file))),
    )
    applyMigrations(database, migrations)
    const scope = { workspaceId: 'synthetic-upgrade', epoch: 'epoch-1', scenarioRunId: 'run' },
      now = '2026-11-10T00:00:00.000Z'
    new WorkspaceRepository(database).install({
      ...scope,
      scenarioId: 'synthetic-upgrade',
      workspaceName: '合成功能检查迁移',
    })
    database.driver
      .prepare(
        "INSERT INTO scenario_definition(scenario_id,version,kind,schema_version) VALUES('synthetic-upgrade','1','candidate','1')",
      )
      .run()
    database.driver
      .prepare(
        "INSERT INTO scenario_epoch_state(workspace_id,epoch,scenario_run_id,scenario_id,deterministic_seed,virtual_time,initial_state_hash) VALUES(?,?,'run','synthetic-upgrade',1,?,?)",
      )
      .run(scope.workspaceId, scope.epoch, now, '0'.repeat(64))
    database.driver
      .prepare(
        "INSERT INTO outpatient_catalog(workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES(?,?,'department','department','general','合成科室','Synthetic department')",
      )
      .run(scope.workspaceId, scope.epoch)
    database.driver
      .prepare(
        `INSERT INTO outpatient_case(workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at)
      VALUES(?,?,'case','run','patient','registration','encounter','account','department','location','task','first-visit',?,?)`,
      )
      .run(scope.workspaceId, scope.epoch, now, now)
    database.driver
      .prepare(
        `INSERT INTO charge_record(workspace_id,epoch,charge_id,case_id,account_id,charge_item_id,category,source_reference,description_zh,description_en,quantity,unit_price_fen,total_fen,status,version,created_at)
      VALUES(?,?,'charge','case','account','item','laboratory','ServiceRequest/original','合成检验','Synthetic laboratory',1,100,100,'billable',3,?)`,
      )
      .run(scope.workspaceId, scope.epoch, now)
    database.driver
      .prepare(
        `INSERT INTO payment_preview(workspace_id,epoch,preview_id,case_id,category,amount_fen,expected_charge_version,simulator_rule,token_hash,expires_at,consumed_at,tenders_json,actor_context_hash,charge_item_id)
      VALUES(?,?,'preview','case','laboratory',100,3,'success','synthetic-token',?,NULL,'[{"method":"cash","amountFen":100}]','synthetic-actor','item')`,
      )
      .run(scope.workspaceId, scope.epoch, now)
    const charges = database.driver.prepare('SELECT * FROM charge_record').all(),
      previews = database.driver.prepare('SELECT * FROM payment_preview').all()
    await Promise.all((await readdir('drizzle'))
      .filter(file => file.endsWith('.sql') && file >= migration && file < thyroidMigration)
      .map(file => copyFile(join('drizzle', file), join(migrations, file))))
    expect(applyMigrations(database, migrations).applied).toEqual([migration, '0114_outpatient-follow-up-source.sql', '0115_clinical-risk-vitals.sql', '0116_guideline-topic-advice.sql', '0117_clinical-quality-override.sql', '0118_item-insurance-coverage.sql', '0119_medication-route.sql', '0120_surgery-notice-and-consent.sql', '0121_surgery-medications-and-nursing.sql', '0122_surgery-ad-hoc-pci.sql', '0123_surgery-preop-policy-and-postop-investigations.sql', '0124_agent-artifacts.sql', '0125_clinical-fact-verification.sql', '0126_local-source-ingestion.sql', '0127_disease-pack-runtime.sql', '0128_bedside-questionnaire-answers.sql', '0129_clinical-prompt-cards.sql', '0130_pack-exit-state.sql', '0131_disease-pack-activation.sql', '0132_drop-dsh-agent-dead-tables.sql', '0133_agent-grant-purpose.sql', '0134_diagnostic-system-actors.sql', '0135_workspace-world-mode.sql', '0136_drop-legacy-audio-tables.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql'])
    expect(database.driver.prepare('SELECT * FROM charge_record').all()).toEqual(
      charges.map(row => ({ ...(row as Record<string, unknown>), coverage_json: null })),
    )
    expect(database.driver.prepare('SELECT * FROM payment_preview').all()).toEqual(previews)
    database.driver.prepare("UPDATE charge_record SET category='examination' WHERE charge_id='charge'").run()
    database.driver.prepare("UPDATE payment_preview SET category='examination' WHERE preview_id='preview'").run()
    database.driver.prepare(`
      INSERT INTO clinical_request_context (workspace_id, epoch, case_id, outpatient_case_id, patient_id, encounter_id)
      VALUES (?, ?, 'case', 'case', 'patient', 'encounter')
    `).run(scope.workspaceId, scope.epoch)
    const insertRequest = database.driver.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, indication_code,
        service_request_id, execution_task_id, status, version, authored_by, authored_at
      ) VALUES (?, ?, ?, 'case', 'examination', ?, 'free-text', ?, ?, 'issued', 1, 'doctor', ?)
    `)
    for (const id of ['ecg', 'tte', 'thyroid']) {
      insertRequest.run(scope.workspaceId, scope.epoch, id, `service-${id}`, `order-${id}`, `task-${id}`, now)
    }
    const insertDetail = () => database.driver.prepare(`
      INSERT INTO examination_request_detail (workspace_id, epoch, request_id, exam_code, indication)
      VALUES (?, ?, ?, ?, '合成功能检查')
    `)
    insertDetail().run(scope.workspaceId, scope.epoch, 'ecg', 'ecg-12-lead')
    insertDetail().run(scope.workspaceId, scope.epoch, 'tte', 'tte')
    expect(() => insertDetail().run(scope.workspaceId, scope.epoch, 'thyroid', 'thyroid-neck-ultrasound')).toThrow(/CHECK constraint failed/)
    const details = database.driver.prepare('SELECT * FROM examination_request_detail ORDER BY request_id')
    const originalDetails = details.all()
    expect(applyMigrations(database).applied).toEqual([thyroidMigration, '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'])
    expect(details.all()).toEqual(originalDetails)
    expect(insertDetail().run(scope.workspaceId, scope.epoch, 'thyroid', 'thyroid-neck-ultrasound').changes).toBe(1)
    expect(() => insertDetail().run(scope.workspaceId, scope.epoch, 'missing', 'thyroid-neck-ultrasound')).toThrow(/FOREIGN KEY constraint failed/)
    expect(database.driver.pragma('foreign_key_check')).toEqual([])
    expect(applyMigrations(database).applied).toEqual([])
  } finally {
    database.close()
    await rm(directory, { recursive: true })
  }
})
