import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { ClinicalRequestContextRepository, CommandExecutor, createBusinessClock, SqliteEpochClockStateStore, type ActorContext, type ClinMeshDatabase, type SeedEpochClockStateInput } from '../../src/kernel/index.ts'
import { BillingRepository } from '../../src/modules/billing/index.ts'
import { IdentityService, syntheticAccounts } from '../../src/modules/identity/index.ts'
import { ScenarioService } from '../../src/modules/case-simulation/index.ts'
import { materializeSyntheticPatient } from '../../src/modules/case-simulation/application/synthetic-patient-materializer.ts'
import { PciCaseSource } from '../../src/modules/case-simulation/index.ts'
import { HospitalCatalogRepository, syntheticNhsaMedicationProductSnapshot } from '../../src/modules/hospital-catalog/index.ts'
import { syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot } from '../../src/modules/hospital-catalog/index.ts'
import {
  OutpatientCaseRepository,
  OutpatientCaseSourceService,
  OutpatientConsultationRepository,
  OutpatientDiagnosisRepository,
  OutpatientDocumentRepository,
  OutpatientRegistrationService,
  OutpatientWorkflowContext,
} from '../../src/modules/outpatient/index.ts'
import { PharmacyRepository } from '../../src/modules/pharmacy/index.ts'
import { allocateRegistrationNumber } from '../../src/infrastructure/sqlite/registration-numbering.ts'
import { applyMigrations, openClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../../src/infrastructure/sqlite/fhir-repository.ts'
import { PatientPersonaRepository } from '../../src/infrastructure/sqlite/patient-persona-repository.ts'
import { SyntheticCaseRepository } from '../../src/infrastructure/sqlite/synthetic-case-repository.ts'
import { SyntheticPatientProfileRepository } from '../../src/infrastructure/sqlite/synthetic-patient-profile-repository.ts'
import { WorkspaceRepository } from '../../src/infrastructure/sqlite/workspace-repository.ts'
import type { preparePciPaymentDrgFixture } from './pci-payment-drg.ts'

// 0102 夹具没有墙钟锚点列。以当时的表结构写入初始状态，命令使用同一固定时刻。
export function legacyPaymentClock(database: ClinMeshDatabase) {
  const now = '2026-08-24T09:00:00+08:00'
  class LegacyState extends SqliteEpochClockStateStore {
    override seedEpochState(input: SeedEpochClockStateInput) {
      database.driver.prepare(`INSERT INTO scenario_epoch_state (
        workspace_id,epoch,scenario_run_id,scenario_id,deterministic_seed,virtual_time,initial_state_hash
      ) VALUES (?,?,?,?,?,?,?)`).run(input.workspaceId, input.epoch, input.scenarioRunId, input.scenarioId,
        input.deterministicSeed, now, input.initialStateHash)
    }
  }
  return { businessClock: createBusinessClock({ mode: 'wall', now: () => new Date(now) }), clockState: new LegacyState(database) }
}

/** A real pre-cutover schema with synthetic legacy money and the progress it funded. */
export async function prepareLegacyPaymentCutover(prepared: Awaited<ReturnType<typeof preparePciPaymentDrgFixture>>) {
  const migrations = join(prepared.directory, 'legacy-migrations')
  await mkdir(migrations)
  const files = (await readdir('drizzle')).filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < '0103_')
  await Promise.all(files.map(file => copyFile(join('drizzle', file), join(migrations, file))))
  const database = openClinMeshDatabase({ databasePath: prepared.options.databasePath, busyTimeoutMs: 5000 })
  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1' }
  const context: ActorContext = { ...scope, actorId: 'synthetic-cutover-administrator', roleCode: 'administrator' }
  const now = '2026-08-24T09:00:00+08:00'
  try {
    applyMigrations(database, migrations)
    new WorkspaceRepository(database).install({ ...scope, scenarioId: 'candidate-fever-outpatient-v3', workspaceName: '合成支付切换验收医院' })
    const fhir = new FhirRepository(database)
    const { businessClock, clockState } = legacyPaymentClock(database)
    const commands = new CommandExecutor(database, fhir, { businessClock })
    const pharmacyRepoForScenario = new PharmacyRepository(database)
    new ScenarioService(database, fhir, commands, syntheticNhsaMedicationProductSnapshot,
      syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot, {
        clockState,
        seedEpochInventoryLots: (workspaceId, epoch, lots) =>
          pharmacyRepoForScenario.seedEpochInventoryLots(workspaceId, epoch, lots),
      }).ensureInitialEpoch(scope)
    await new IdentityService(database, { authBaseUrl: prepared.options.authBaseUrl, authSecret: prepared.options.authSecret,
      commands, trustedOrigins: prepared.options.trustedOrigins }).seedSyntheticAccounts({ password: prepared.password, workspaceId: scope.workspaceId })
    const profiles = new SyntheticPatientProfileRepository(database), cases = new SyntheticCaseRepository(database)
    const personas = new PatientPersonaRepository(database, cases)
    const source = new PciCaseSource(commands, profiles, cases, personas).prepare(context, { expectedEpoch: scope.epoch }, 'synthetic-legacy-source').data
    const registrar = syntheticAccounts.find(account => account.roleCode === 'registrar')!
    const registrarContext: ActorContext = { ...scope, actorId: registrar.actorId, roleCode: registrar.roleCode,
      practitionerId: registrar.practitionerId, practitionerRoleId: 'practitioner-role-registrar',
      organizationId: 'organization-clinmesh', locationId: 'location-registrar' }
    const profile = profiles.getRevision(scope.workspaceId, source.profileId, source.case.profileRevision)!
    const brief = personas.getRevision(scope.workspaceId, source.case.caseId, source.case.activeBriefRevision!)!
    const start = { key: 'synthetic-legacy-start-outpatient', request: {
      activeBriefRevision: brief.revision, departmentId: 'department-general-medicine', expectedCaseRevision: source.case.revision,
      locationId: 'location-outpatient', visitDate: '2026-08-24', visitTypeId: 'visit-general',
    } }
    const hospitalCatalog = new HospitalCatalogRepository(database)
    const workspaceRepo = new WorkspaceRepository(database)
    const billingRepo = new BillingRepository(database)
    const outpatientCtx = new OutpatientWorkflowContext({
      billing: {
        recordOutpatientRegistrationCharge: (
          ctx: ActorContext,
          input: Parameters<BillingRepository['insertChargeRecord']>[1],
        ) => billingRepo.insertChargeRecord(ctx, {
          ...input,
          category: 'registration',
          coverageJson: input.coverageJson ?? null,
        }),
      } as never,
      cases: new OutpatientCaseRepository(database),
      catalog: {
        findActiveOutpatientItem: (s, itemId, kind) => hospitalCatalog.findActiveOutpatientCatalogItem(s.workspaceId, s.epoch, itemId, kind),
        findOutpatientDepartmentCode: (s, deptId) => hospitalCatalog.findOutpatientDepartmentCode(s.workspaceId, s.epoch, deptId),
        listActiveRegistrationItems: s => hospitalCatalog.listActiveRegistrationCatalogItems(s.workspaceId, s.epoch),
        listOutpatientItemsByKindAndIds: (s, kind, ids) => hospitalCatalog.listOutpatientCatalogItemsByKindAndIds(s.workspaceId, s.epoch, kind, ids),
        listActiveOutpatientItemsByKindAndIds: (s, kind, ids) => hospitalCatalog.listActiveOutpatientCatalogItemsByKindAndIds(s.workspaceId, s.epoch, kind, ids),
        listActiveClinicalItems: s => hospitalCatalog.listActiveClinicalCatalogItems(s.workspaceId, s.epoch),
        listActiveDiagnoses: s => hospitalCatalog.listActiveDiagnosesFull(s.workspaceId, s.epoch),
        findActiveDiagnosisById: (s, itemId) => hospitalCatalog.findActiveDiagnosisById(s.workspaceId, s.epoch, itemId),
        findDiagnosisByIdAnyStatus: (s, itemId) => hospitalCatalog.findDiagnosisByIdAnyStatus(s.workspaceId, s.epoch, itemId),
        findDiagnosisItemIdByCode: (s, codeSystem, code) => hospitalCatalog.findDiagnosisItemIdByCode(s.workspaceId, s.epoch, codeSystem, code),
        searchGeneralHospitalServices: (s, input) => hospitalCatalog.searchGeneralHospitalServices(s.workspaceId, s.epoch, input),
        findActiveGeneralHospitalService: (s, serviceId) => hospitalCatalog.findActiveGeneralHospitalService(s.workspaceId, s.epoch, serviceId),
        diagnosisReferenceById: () => undefined,
        diagnosisReferenceByCode: () => undefined,
        medicationReferenceById: () => undefined,
      },
      cds: {} as never,
      commands,
      consultations: new OutpatientConsultationRepository(database),
      diagnoses: new OutpatientDiagnosisRepository(database),
      diagnostics: {
        registerOutpatientRequestContext: (
          ctx: { readonly workspaceId: string; readonly epoch: string },
          input: { readonly caseId: string; readonly patientId: string; readonly encounterId: string },
        ) => new ClinicalRequestContextRepository(database).insertOutpatientRequestContext(ctx, input),
      } as never,
      documents: new OutpatientDocumentRepository(database),
      externalContext: {
        virtualTime: actor => businessClock.now({ workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }),
        assertCurrentWorkspaceContext: actor => workspaceRepo.assertCurrent(actor, actor.scenarioRunId),
        assertActiveWorkspaceContext: actor => workspaceRepo.assertActive(actor, actor.scenarioRunId),
        readWorkspaceContextStatus: actor => workspaceRepo.readWorkspaceContextStatus(actor),
        allocateRegistrationNumber: visitDate => allocateRegistrationNumber(database, visitDate),
        registerOutpatientRequestContext: (ctx, input) => (
          new ClinicalRequestContextRepository(database).insertOutpatientRequestContext(ctx, input)
        ),
        runImmediateTransaction: work => database.driver.transaction(work).immediate(),
        runWithSavepoint: (_name, work) => work(),
        isInpatientCase: () => false,
        hasPendingModelReplyWait: () => false,
        hasActiveInpatientWork: () => false,
        markScenarioRunCompleted: () => false,
        hasActiveInpatientAdmission: () => false,
        readCasePersonaBinding: () => undefined,
        listDraftDeletionTraceRows: () => [],
        readOutpatientCaseSource: () => undefined,
        readUniquePatientCaseSource: () => undefined,
        hasVisibleHistoryEntry: () => false,
        listVisibleHistory: ({ page, pageSize }) => ({ items: [], page, pageSize, total: 0 }),
        readVisibleHistoryDetail: () => undefined,
        listVisibleHistoryDetails: () => [],
        listInpatientHistoryItems: () => [],
        readInpatientHistoryDetail: () => {
          throw new Error('Unused in payment-cutover fixture')
        },
        listSyntheticCaseReplays: () => [],
        findSyntheticCaseInstance: (workspaceId, caseId) => cases.findSyntheticCaseInstanceSummary(workspaceId, caseId),
        hasSyntheticCaseMaterialization: (workspaceId, caseId) => cases.hasSyntheticCaseMaterialization(workspaceId, caseId),
        markSyntheticCaseStarted: input => cases.markStarted(input),
        materializeSyntheticPatient: input => materializeSyntheticPatient(input, cases, businessClock.now(input.context)),
        insertSyntheticCaseMaterialization: (actor, input) => cases.insertOutpatientCaseMaterialization(actor, input),
      },
      fhir,
      now: () => new Date(),
      pharmacy: {} as never,
      tokenSecret: prepared.options.cursorSecret,
    })
    outpatientCtx.attachPorts({ hasBilling: false, hasDiagnostics: false })
    const started = new OutpatientRegistrationService({
      context: outpatientCtx,
      caseSources: new OutpatientCaseSourceService(outpatientCtx),
    }).startSyntheticCase({
      ...start.request, brief, context: registrarContext, idempotencyKey: start.key, profile, syntheticCase: source.case,
    }).data
    const legacy = { patientId: started.patientId, admissionId: 'synthetic-legacy-admission',
      outpatientCaseId: started.outpatientCaseId, paymentId: 'synthetic-legacy-payment', receiptKey: 'synthetic-legacy-receipt' }
    commands.execute({ context, operation: 'synthetic.legacy.payment-chain', input: legacy, idempotencyKey: legacy.receiptKey,
      expectedVersions: {}, dataSchema: z.object({ admissionId: z.string(), paymentId: z.string() }) }, () => {
      database.driver.prepare(`UPDATE synthetic_case_instance SET status='completed',revision=revision+1 WHERE workspace_id=? AND case_id=?`)
        .run(scope.workspaceId, source.case.caseId)
      database.driver.prepare(`INSERT INTO inpatient_admission
        (workspace_id,epoch,admission_id,patient_id,inpatient_number,admission_route,source_case_id,ward_id,organization_id,status,financial_status,record_status,registered_at)
        VALUES(?,?,?,?,'SYN-OLD-001','direct',?,'ward-general','organization-inpatient-medicine','cleared','settled','archived',?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, legacy.patientId, source.case.caseId, now)
      database.driver.prepare(`INSERT INTO inpatient_deposit VALUES(?,?,'legacy-deposit',?,10000,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, now)
      database.driver.prepare(`INSERT INTO inpatient_charge
        (workspace_id,epoch,charge_id,admission_id,organization_id,kind,source_id,service_date,amount_fen,virtual_time)
        VALUES(?,?,'legacy-charge',?,'organization-inpatient-medicine','bed','legacy-bed','2026-08-24',10000,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, now)
      const frozen = JSON.stringify({ synthetic: true, chargesFen: 10000, transactions: [{ id: 'legacy-deposit', amountFen: 10000 }] })
      database.driver.prepare(`INSERT INTO inpatient_settlement VALUES(?,?,'legacy-settlement',?,?,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, frozen, now)
      database.driver.prepare(`INSERT INTO inpatient_record_revision VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, 1, 'synthetic-legacy-sources', frozen, '{}', context.actorId, 'practitioner-role-inpatient-doctor', now)
      database.driver.prepare(`INSERT INTO inpatient_record_review VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, 'legacy-review', 1, 'synthetic-legacy-sources', 'approved', null,
          context.actorId, 'practitioner-role-medical-records', now)
      database.driver.prepare(`INSERT INTO inpatient_record_archive
        (workspace_id,epoch,admission_id,archive_id,revision,review_id,sources_hash,snapshot_json,actor_id,practitioner_role_id,recorded_at)
        VALUES(?,?,?,'legacy-archive',1,'legacy-review','synthetic-legacy-sources',?,?,?,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.admissionId, frozen, context.actorId, 'practitioner-role-medical-records', now)
      database.driver.prepare(`UPDATE outpatient_case SET status='awaiting-lis',updated_at=? WHERE workspace_id=? AND epoch=? AND case_id=?`)
        .run(now, scope.workspaceId, scope.epoch, legacy.outpatientCaseId)
      database.driver.prepare(`INSERT INTO charge_record
        (workspace_id,epoch,charge_id,case_id,account_id,charge_item_id,category,source_reference,description_zh,description_en,quantity,unit_price_fen,total_fen,status,version,created_at)
        VALUES(?,?,'legacy-lab-charge',?,'legacy-account','legacy-lab-item','laboratory','ServiceRequest/legacy-lab','合成已付检验','Synthetic paid lab',1,6800,6800,'paid',2,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.outpatientCaseId, now)
      database.driver.prepare(`INSERT INTO payment_preview
        (workspace_id,epoch,preview_id,case_id,charge_item_id,category,amount_fen,expected_charge_version,simulator_rule,token_hash,expires_at,consumed_at)
        VALUES(?,?,'legacy-preview',?,'legacy-lab-item','laboratory',6800,1,'success','synthetic-legacy-token',?,?)`)
        .run(scope.workspaceId, scope.epoch, legacy.outpatientCaseId, now, now)
      database.driver.prepare(`INSERT INTO payment_transaction
        (workspace_id,epoch,payment_id,case_id,category,amount_fen,outcome,correlation_id,preview_id,created_at,recovery_outcome)
        VALUES(?,?,?,?,'laboratory',6800,'success','synthetic-legacy-correlation','legacy-preview',?,'success')`)
        .run(scope.workspaceId, scope.epoch, legacy.paymentId, legacy.outpatientCaseId, now)
      database.driver.prepare(`INSERT INTO payment_allocation VALUES(?,?,?,'legacy-lab-item',6800)`)
        .run(scope.workspaceId, scope.epoch, legacy.paymentId)
      database.driver.prepare(`INSERT INTO payment_tender VALUES(?,?,?,'cash',6800,0)`)
        .run(scope.workspaceId, scope.epoch, legacy.paymentId)
      return { data: { admissionId: legacy.admissionId, paymentId: legacy.paymentId }, effects: [] }
    })
    if ((database.driver.pragma('foreign_key_check') as unknown[]).length !== 0) throw new Error('Synthetic pre-cutover fixture has invalid foreign keys')
    return { source, legacy, start }
  } finally {
    database.close()
  }
}
