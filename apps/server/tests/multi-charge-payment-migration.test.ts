import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { CommandExecutor, createBusinessClock } from '../src/kernel/index.ts'
import { BillingRepository, PaymentCollection, PaymentLedger } from '../src/modules/billing/index.ts'
import { createBillingContextAdapter, createBillingSimulatorAdapter } from './fixtures/billing-test-adapters.ts'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'

it('0111非空升级保留原款、零金额分配、旧退款预览和回执并约束完整分配归属', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-multi-charge-upgrade-'))
  const database = openClinMeshDatabase({ databasePath: join(directory, 'hospital.sqlite'), busyTimeoutMs: 5000 })
  const migration = '0111_multi-charge-payment-collection.sql'
  try {
    const migrations = join(directory, 'migrations')
    await mkdir(migrations)
    await Promise.all((await readdir('drizzle')).filter(file => file.endsWith('.sql') && file < migration)
      .map(file => copyFile(join('drizzle', file), join(migrations, file))))
    applyMigrations(database, migrations)
    const context = { workspaceId: 'synthetic-upgrade', epoch: 'epoch-1', scenarioRunId: 'run', actorId: 'cashier', roleCode: 'cashier' }
    const now = '2026-11-10T00:00:00.000Z'
    new WorkspaceRepository(database).install({ ...context, scenarioId: 'synthetic-upgrade', workspaceName: '合成多费用升级' })
    database.driver.prepare(`INSERT INTO scenario_definition(scenario_id,version,kind,schema_version) VALUES ('synthetic-upgrade','1','candidate','1')`).run()
    database.driver.prepare(`INSERT INTO scenario_epoch_state(workspace_id,epoch,scenario_run_id,scenario_id,deterministic_seed,virtual_time,initial_state_hash)
      VALUES (?,?,'run','synthetic-upgrade',1,?,?)`).run(context.workspaceId, context.epoch, now, '0'.repeat(64))
    database.driver.prepare(`INSERT INTO outpatient_catalog(workspace_id,epoch,item_id,kind,code,name_zh,name_en)
      VALUES (?,?,'department','department','general','合成科室','Synthetic department')`).run(context.workspaceId, context.epoch)
    database.driver.prepare(`INSERT INTO outpatient_case(workspace_id,epoch,case_id,scenario_run_id,patient_id,registration_id,encounter_id,
      account_id,department_id,location_id,initial_task_id,status,arrived_at,updated_at)
      VALUES (?,?,'case','run','patient','registration','encounter','account','department','location','task','awaiting-lab-payment',?,?)`)
      .run(context.workspaceId, context.epoch, now, now)
    database.driver.prepare(`INSERT INTO clinical_request_context(workspace_id,epoch,case_id,outpatient_case_id,patient_id,encounter_id)
      VALUES (?,?,'case','case','patient','encounter')`).run(context.workspaceId, context.epoch)
    database.driver.prepare(`INSERT INTO scenario_simulator_rule(workspace_id,epoch,simulator,rule_code,outcome,config_json)
      VALUES (?,?,'payment','success','success','{}')`).run(context.workspaceId, context.epoch)
    for (const [id, amount] of [['charge', 100], ['zero', 0], ['second', 100]] as const) {
      database.driver.prepare(`INSERT INTO charge_record(workspace_id,epoch,charge_id,case_id,account_id,charge_item_id,category,source_reference,
        description_zh,description_en,quantity,unit_price_fen,total_fen,status,version,created_at)
        VALUES (?,?,?,'case','account',?,'laboratory',?,'合成检验','Synthetic laboratory',1,?,?,'billable',1,?)`)
        .run(context.workspaceId, context.epoch, id, id, `ServiceRequest/${id}`, amount, amount, now)
    }
    const billingRepo = new BillingRepository(database)
    const businessClock = createBusinessClock({ mode: 'wall', now: () => new Date(now) })
    const collection = new PaymentCollection({
      repository: billingRepo,
      contextPort: createBillingContextAdapter(database, businessClock),
      simulator: createBillingSimulatorAdapter(database),
    })
    const commands = new CommandExecutor(database, new FhirRepository(database), { businessClock })
    const config = { context, operation: 'payment.confirm', input: { previewId: 'original-preview', commitToken: 'synthetic-original-token' },
      expectedVersions: {}, idempotencyKey: 'synthetic-original-key', dataSchema: z.object({ paymentId: z.string() }) }
    const original = commands.execute(config, () => {
      const payment = collection.create(context, { owner: { kind: 'outpatient', id: 'case' }, purpose: 'outpatient-charge', previewId: 'original-preview',
        amountFen: 100, tenders: [{ method: 'bank-card', amountFen: 100 }], simulatorRule: 'success', createdAt: now })
      database.driver.prepare(`INSERT INTO outpatient_payment_allocation(workspace_id,epoch,payment_id,case_id,charge_item_id,amount_fen)
        VALUES (?,?,?,'case','charge',100)`).run(context.workspaceId, context.epoch, payment.paymentId)
      return { data: { paymentId: payment.paymentId }, effects: [] }
    })
    const zero = database.driver.transaction(() => collection.create(context, { owner: { kind: 'outpatient', id: 'case' }, purpose: 'outpatient-charge',
      previewId: 'zero-preview', amountFen: 0, tenders: [{ method: 'cash', amountFen: 0 }], simulatorRule: 'success', createdAt: now }))()
    database.driver.prepare(`INSERT INTO outpatient_payment_allocation(workspace_id,epoch,payment_id,case_id,charge_item_id,amount_fen)
      VALUES (?,?,?,'case','zero',0)`).run(context.workspaceId, context.epoch, zero.paymentId)
    for (const consumed of [null, now]) {
      database.driver.prepare(`INSERT INTO outpatient_refund_preview(workspace_id,epoch,preview_id,payment_id,amount_fen,source_version,charge_version,
        simulator_rule,actor_context_hash,token_hash,expires_at,consumed_at) VALUES (?,?,?,?,50,1,1,'success','original-actor-hash','original-token-hash',?,?)`)
        .run(context.workspaceId, context.epoch, consumed === null ? 'refund-active' : 'refund-consumed', original.data.paymentId, '2026-11-10T00:05:00.000Z', consumed)
    }
    const preservedTables = ['collection_transaction', 'collection_tender', 'command_receipt', 'charge_record']
    const originalRows = preservedTables.map(table => database.driver.prepare(`SELECT * FROM ${table}`).all())
    const rowList = z.array(z.record(z.string(), z.unknown()))
    const previews = rowList.parse(database.driver.prepare('SELECT * FROM outpatient_refund_preview ORDER BY preview_id').all())
    const allocations = rowList.parse(database.driver.prepare('SELECT * FROM outpatient_payment_allocation ORDER BY payment_id').all())

    expect(applyMigrations(database).applied).toEqual([
      migration,
      '0112_medication-frequency.sql',
      '0113_functional-examination.sql',
      '0114_outpatient-follow-up-source.sql',
      '0115_clinical-risk-vitals.sql',
      '0116_guideline-topic-advice.sql',
      '0117_clinical-quality-override.sql',
      '0118_item-insurance-coverage.sql',
      '0119_medication-route.sql',
      '0120_surgery-notice-and-consent.sql',
      '0121_surgery-medications-and-nursing.sql',
      '0122_surgery-ad-hoc-pci.sql',
      '0123_surgery-preop-policy-and-postop-investigations.sql',
      '0124_agent-artifacts.sql',
      '0125_clinical-fact-verification.sql',
      '0126_local-source-ingestion.sql',
      '0127_disease-pack-runtime.sql',
      '0128_bedside-questionnaire-answers.sql',
      '0129_clinical-prompt-cards.sql',
      '0130_pack-exit-state.sql',
      '0131_disease-pack-activation.sql',
      '0132_drop-dsh-agent-dead-tables.sql',
      '0133_agent-grant-purpose.sql',
      '0134_diagnostic-system-actors.sql',
      '0135_workspace-world-mode.sql',
      '0136_drop-legacy-audio-tables.sql',
      '0137_drop-scenario-epoch-state-definition-fk.sql',
      '0138_fhir-resource-source-module.sql',
      '0139_hospital-concept-mapping.sql',
      '0140_outpatient-intake-and-payment-policies.sql',
      '0141_inbound-reliability-and-system-background.sql',
      '0142_external-report-receipt-and-finding-link.sql',
      '0143_launch-ticket-jti.sql',
      '0144_inbound-processed-message.sql',
      '0145_command-delegation-columns.sql',
      '0146_practitioner-role-followup-nurse.sql',
      '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
    ])
    preservedTables.forEach((table, index) => expect(database.driver.prepare(`SELECT * FROM ${table}`).all()).toEqual(
      table === 'charge_record'
        ? rowList.parse(originalRows[index]).map(row => ({ ...row, coverage_json: null }))
        : table === 'command_receipt'
          ? rowList.parse(originalRows[index]).map(row => ({
              ...row,
              agent_grant_id: null,
              delegated_session_id: null,
              delegating_actor_id: null,
            }))
          : originalRows[index],
    ))
    expect(database.driver.prepare('SELECT * FROM outpatient_refund_preview ORDER BY preview_id').all())
      .toEqual(previews.map(preview => ({ ...preview, charge_item_id: 'charge' })))
    expect(database.driver.prepare('SELECT * FROM outpatient_payment_allocation ORDER BY payment_id').all())
      .toEqual(allocations.map(allocation => ({ ...allocation, position: 0 })))
    expect(commands.execute(config, () => { throw new Error('原回执禁止重执行') })).toEqual(original)
    expect(new PaymentLedger(billingRepo).attempts(context, 'case').items.find(item => item.paymentId === zero.paymentId))
      .toMatchObject({ amountFen: 0, chargeItemId: 'zero', tenders: [{ method: 'cash', amountFen: 0 }] })

    database.driver.transaction(() => {
      const multi = collection.create(context, { owner: { kind: 'outpatient', id: 'case' }, purpose: 'outpatient-charge', previewId: 'multi-preview',
        amountFen: 100, tenders: [{ method: 'cash', amountFen: 100 }], simulatorRule: 'success', createdAt: now })
      const ledger = new PaymentLedger(billingRepo)
      ledger.allocate(context, multi.paymentId, 'case', 'charge', 40, 0)
      ledger.allocate(context, multi.paymentId, 'case', 'second', 60, 1)
      expect(() => ledger.allocate(context, multi.paymentId, 'case', 'charge', 1, 2)).toThrow()
      expect(() => ledger.allocate(context, multi.paymentId, 'other-case', 'zero', 1, 2)).toThrow()
      expect(() => ledger.allocate(context, multi.paymentId, 'case', 'missing-charge', 1, 2)).toThrow()
      expect(ledger.attempts(context, 'case').items.find(item => item.paymentId === multi.paymentId))
        .toMatchObject({ kind: 'multi-charge', amountFen: 100, allocations: [{ chargeItemId: 'charge', amountFen: 40 }, { chargeItemId: 'second', amountFen: 60 }] })
    })()
    expect(applyMigrations(database).applied).toEqual([])
    expect(database.driver.pragma('foreign_key_check')).toEqual([])
  } finally { database.close(); await rm(directory, { recursive: true }) }
}, 30_000)
