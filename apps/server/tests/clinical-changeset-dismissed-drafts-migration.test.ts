import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  expectedSchemaVersion,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { ClinicalProposalRepository } from '../src/modules/clinical-proposal/infra/clinical-proposal-repository.ts'

const MIGRATION_FILE = '0201_clinical-changeset-dismissed-drafts.sql'
const NOW = '2026-08-24T00:00:00.000Z'
const SHA64_A = 'a'.repeat(64)
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) {
    await close()
  }
})

async function createLegacyDatabase() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-dismissed-drafts-migration-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openClinMeshDatabase({
    databasePath: join(directory, 'hospital.sqlite'),
    busyTimeoutMs: 5000,
  })
  cleanups.push(async () => database.close())

  const priorDir = join(directory, 'migrations')
  const sourceDir = resolve(import.meta.dirname, '../drizzle')
  await mkdir(priorDir)
  for (const file of await readdir(sourceDir)) {
    if (file < MIGRATION_FILE && file.endsWith('.sql')) {
      await copyFile(join(sourceDir, file), join(priorDir, file))
    }
  }
  applyMigrations(database, priorDir)

  new WorkspaceRepository(database).install({
    workspaceId: 'w',
    workspaceName: '合成已忽略草稿迁移测试',
    epoch: 'e',
    scenarioId: 's',
    scenarioRunId: 'r',
    createdAt: NOW,
  })
  database.driver.exec(`
    INSERT INTO workspace_actor VALUES ('w', 'doctor', 'human', 'active', '${NOW}');
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
    ) VALUES ('w', 'doctor-role', 'practitioner', 'outpatient-doctor', 'dept', 'loc', 1);
    INSERT INTO clinical_changeset (
      workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
      rev, status, opened_by_actor_id, created_at, updated_at
    ) VALUES (
      'w', 'e', 'cs-1', 'pat-1', 'outpatient', 'case-1',
      1, 'open', 'doctor', '${NOW}', '${NOW}'
    );
  `)
  return { database, directory }
}

function makeDismissedDraft(draftId: string, chiefComplaint: string) {
  return {
    draftId,
    turnId: 'turn-1',
    fieldPath: 'clinicalNote.chiefComplaint',
    kind: 'fill' as const,
    value: chiefComplaint,
    rationale: '结合主诉整理',
    proposedByActorId: 'clinician-assistant',
    proposedByPractitionerRoleId: null,
    proposedAt: NOW,
    sourceReferences: [],
    stale: false,
    staleReason: null,
    staleDetectedAt: null,
    precheck: {
      status: 'passed' as const,
      cdsEvaluated: false,
      checkedAt: NOW,
      issues: [],
    },
  }
}

describe('0201_clinical-changeset-dismissed-drafts migration', () => {
  it('无损迁移 draft / discarded / committed 组中的 $._dismissedDrafts 至独立列，并收紧触发器', async () => {
    const { database } = await createLegacyDatabase()
    const draftDismissed = [makeDismissedDraft('draft-1', '胸闷 3 天')]
    const discardedDismissed = [makeDismissedDraft('draft-2', '气促 2 天')]
    const committedDismissed = [makeDismissedDraft('draft-3', '心悸 1 天')]

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-draft', 'clinical-note', 0, 1,
        ?, '[]', '[]', 'draft', ?, ?
      )
    `).run(JSON.stringify({
      chiefComplaint: '阵发性胸闷',
      _fieldOrigins: {
        'clinicalNote.chiefComplaint': {
          sourceKind: 'doctor-edit',
          adoptionMode: 'manual',
          updatedAt: NOW,
        },
      },
      _dismissedDrafts: draftDismissed,
    }), NOW, NOW)

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-discarded', 'diagnosis-set', 1, 2,
        ?, '[]', '[]', 'discarded', ?, ?
      )
    `).run(JSON.stringify({
      diagnoses: [],
      _dismissedDrafts: discardedDismissed,
    }), NOW, NOW)

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status,
        run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
        frozen_expected_versions_json, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-committed', 'clinical-note', 0, 3,
        ?, '[]', '[]', 'committed',
        'run-1', 'v1', 'internal-command', 'encounter.clinical-document.sign',
        'clinical-document.sign', 'idem-committed-1', ?,
        'doctor', 'doctor-role', ?,
        'doctor', 'doctor-role', '{}', '{}', ?, ?
      )
    `).run(JSON.stringify({
      chiefComplaint: '已签批主诉',
      _dismissedDrafts: committedDismissed,
    }), SHA64_A, NOW, NOW, NOW)

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-plain', 'prescription-sheet', 3, 4,
        '{}', '[]', '[]', 'draft', ?, ?
      )
    `).run(NOW, NOW)

    // 执行 0201 及后续迁移
    expect(applyMigrations(database)).toEqual({
      applied: [MIGRATION_FILE, '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    // 幂等重跑
    expect(applyMigrations(database)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(database.driver.pragma('foreign_key_check')).toEqual([])

    const rawRows = database.driver.prepare(`
      SELECT group_id, payload_json, dismissed_agent_draft_json
      FROM clinical_changeset_group
      WHERE workspace_id = 'w' AND epoch = 'e' AND changeset_id = 'cs-1'
      ORDER BY created_seq ASC
    `).all() as Array<{
      group_id: string
      payload_json: string
      dismissed_agent_draft_json: string
    }>

    expect(rawRows).toHaveLength(4)
    for (const row of rawRows) {
      const parsedPayload = JSON.parse(row.payload_json) as Record<string, unknown>
      expect(parsedPayload).not.toHaveProperty('_dismissedDrafts')
    }
    expect(JSON.parse(rawRows[0]!.payload_json)).toEqual({
      chiefComplaint: '阵发性胸闷',
      _fieldOrigins: {
        'clinicalNote.chiefComplaint': {
          sourceKind: 'doctor-edit',
          adoptionMode: 'manual',
          updatedAt: NOW,
        },
      },
    })
    expect(JSON.parse(rawRows[0]!.dismissed_agent_draft_json)).toEqual(draftDismissed)
    expect(JSON.parse(rawRows[1]!.payload_json)).toEqual({ diagnoses: [] })
    expect(JSON.parse(rawRows[1]!.dismissed_agent_draft_json)).toEqual(discardedDismissed)
    expect(JSON.parse(rawRows[2]!.payload_json)).toEqual({ chiefComplaint: '已签批主诉' })
    expect(JSON.parse(rawRows[2]!.dismissed_agent_draft_json)).toEqual(committedDismissed)
    expect(rawRows[3]!.dismissed_agent_draft_json).toBe('[]')

    // Repository 读取验证
    const repo = new ClinicalProposalRepository(database)
    const scope = { workspaceId: 'w', epoch: 'e' }
    const draftGroup = repo.findGroupById(scope, 'cs-1', 'g-draft')
    expect(draftGroup?.dismissed_drafts).toEqual(draftDismissed)
    expect(draftGroup?.field_origins).toEqual({
      'clinicalNote.chiefComplaint': {
        sourceKind: 'doctor-edit',
        adoptionMode: 'manual',
        updatedAt: NOW,
      },
    })
    expect(repo.findGroupById(scope, 'cs-1', 'g-plain')?.dismissed_drafts).toBeUndefined()

    // 触发器验证 1：未签批 discarded 组允许更新 dismissed_agent_draft_json（如恢复时清理）
    expect(repo.updateGroupDraftsAndDismissed(scope, {
      changesetId: 'cs-1',
      groupId: 'g-discarded',
      expectedStatus: 'discarded',
      agentDraftJson: '[]',
      dismissedDrafts: [],
      updatedAt: '2026-08-24T00:05:00.000Z',
    })).toBe(true)
    expect(repo.findGroupById(scope, 'cs-1', 'g-discarded')?.dismissed_drafts).toBeUndefined()

    // 触发器验证 2：未签批 discarded 组绝不允许篡改 payload_json 或回退 status
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET payload_json = '{"diagnoses":[{"code":"I20"}]}' WHERE group_id = 'g-discarded'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET status = 'draft' WHERE group_id = 'g-discarded'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 触发器验证 3：committed 终态组完全不可变（含 payload_json、dismissed_agent_draft_json 与 status）
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET payload_json = '{"chiefComplaint":"篡改"}' WHERE group_id = 'g-committed'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET dismissed_agent_draft_json = '[]' WHERE group_id = 'g-committed'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET status = 'failed' WHERE group_id = 'g-committed'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 触发器验证 4：已签批的 discarded 组（approved_by_actor_id IS NOT NULL）同样禁止修改 dismissed_agent_draft_json
    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, dismissed_agent_draft_json, status,
        run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-signed-discarded', 'diagnosis-set', 1, 5,
        '{}', '[]', '[]', ?, 'discarded',
        'run-signed-discard', 'v1', 'internal-command', 'encounter.diagnosis.confirm',
        'encounter.confirm-diagnosis', 'idem-signed-discard-1', ?,
        'doctor', 'doctor-role', ?, ?, ?
      )
    `).run(JSON.stringify(discardedDismissed), SHA64_A, NOW, NOW, NOW)
    expect(() => database.driver.prepare(
      `UPDATE clinical_changeset_group SET dismissed_agent_draft_json = '[]' WHERE group_id = 'g-signed-discarded'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
  })

  it('历史行 $._dismissedDrafts 为非数组损坏值时安全回退默认空数组并清除旧键', async () => {
    const { database } = await createLegacyDatabase()

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-corrupt-null', 'clinical-note', 0, 1,
        ?, '[]', '[]', 'draft', ?, ?
      )
    `).run(JSON.stringify({ chiefComplaint: '咳嗽', _dismissedDrafts: null }), NOW, NOW)

    database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        payload_json, locked_field_paths_json, agent_draft_json, status, created_at, updated_at
      ) VALUES (
        'w', 'e', 'cs-1', 'g-corrupt-obj', 'diagnosis-set', 1, 2,
        ?, '[]', '[]', 'discarded', ?, ?
      )
    `).run(JSON.stringify({ diagnoses: [], _dismissedDrafts: { unexpected: true } }), NOW, NOW)

    expect(applyMigrations(database)).toEqual({
      applied: [MIGRATION_FILE, '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })

    const rows = database.driver.prepare(`
      SELECT group_id, payload_json, dismissed_agent_draft_json
      FROM clinical_changeset_group
      WHERE workspace_id = 'w' AND epoch = 'e' AND changeset_id = 'cs-1'
      ORDER BY created_seq ASC
    `).all() as Array<{
      group_id: string
      payload_json: string
      dismissed_agent_draft_json: string
    }>

    expect(rows).toEqual([
      {
        group_id: 'g-corrupt-null',
        payload_json: JSON.stringify({ chiefComplaint: '咳嗽' }),
        dismissed_agent_draft_json: '[]',
      },
      {
        group_id: 'g-corrupt-obj',
        payload_json: JSON.stringify({ diagnoses: [] }),
        dismissed_agent_draft_json: '[]',
      },
    ])
  })

  it('空库直接执行全量迁移幂等且列默认值为空数组', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-dismissed-drafts-fresh-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const database = openClinMeshDatabase({
      databasePath: join(directory, 'fresh.sqlite'),
      busyTimeoutMs: 5000,
    })
    cleanups.push(async () => database.close())

    const first = applyMigrations(database)
    expect(first.schemaVersion).toBe(expectedSchemaVersion())
    expect(first.applied).toContain(MIGRATION_FILE)
    expect(applyMigrations(database)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })

    const col = database.driver.prepare(
      "SELECT name, type, dflt_value, \"notnull\" FROM pragma_table_info('clinical_changeset_group') WHERE name = 'dismissed_agent_draft_json'",
    ).get()
    expect(col).toEqual({
      name: 'dismissed_agent_draft_json',
      type: 'TEXT',
      dflt_value: "'[]'",
      notnull: 1,
    })
  })
})
