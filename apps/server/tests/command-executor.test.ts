import { createBusinessClock } from '../src/kernel/index.ts'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  CommandConflictError,
  CommandExecutor,
  CommandReceiptNotFoundError,
  provenanceAgents,
  resolveActorKind,
} from '../src/kernel/index.ts'
import { AuditQuery } from '../src/kernel/index.ts'
import { OutboxRepository } from '../src/infrastructure/sqlite/outbox-repository.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { WorkspaceContextError } from '../src/infrastructure/sqlite/workspace-repository.ts'
import {
  applyMigrations,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { IdentityError, assertSystemActorOperationAllowed } from '../src/modules/identity/index.ts'

describe('CommandExecutor', () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  })

  it('returns the first result for an identical idempotent command and rejects payload reuse', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    const workspaceRepository = new WorkspaceRepository(database)
    workspaceRepository.install({
      ...repositoryContext,
      scenarioId: 'outpatient-fever-001',
      scenarioRunId: 'run-001',
      workspaceName: '合成医院工作区',
    })
    const fhirRepository = new FhirRepository(database, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const executor = new CommandExecutor(database, fhirRepository, {
      now: () => new Date('2026-08-24T01:00:00.000Z'),
    })
    const context = {
      actorId: 'actor-registrar',
      organizationId: 'org-clinmesh',
      practitionerId: 'practitioner-registrar',
      practitionerRoleId: 'role-registrar',
      roleCode: 'registrar',
      scenarioRunId: 'run-001',
      ...repositoryContext,
    }
    const execute = (patientName: string) => executor.execute({
      context,
      dataSchema: z.object({ patientId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'register-001',
      input: { patientName },
      operation: 'registration.register',
    }, transaction => {
      const patient = transaction.fhir.create(repositoryContext, {
        resourceType: 'Patient',
        id: 'patient-001',
        name: [{ text: patientName }],
      })
      transaction.enqueue({
        dedupKey: 'patient-created-001',
        kind: 'patient-created',
        payload: { patientId: patient.id },
      })
      return {
        data: { patientId: patient.id },
        effects: [{
          kind: 'created' as const,
          reference: `Patient/${patient.id}`,
          versionId: patient.meta?.versionId ?? '1',
        }],
      }
    })

    const startedAt = performance.now()
    const first = execute('合成患者甲')
    expect(performance.now() - startedAt).toBeLessThan(1_000)
    const replay = execute('合成患者甲')

    expect(replay).toEqual(first)
    expect(executor.readReceipt(context, 'registration.register', 'register-001')).toEqual({
      idempotencyKey: 'register-001',
      operationId: 'registration.register',
      response: first,
      status: 'completed',
    })
    expect(() => executor.readReceipt(
      { ...context, actorId: 'actor-other' },
      'registration.register',
      'register-001',
    )).toThrowError(CommandReceiptNotFoundError)
    expect(fhirRepository.history(repositoryContext, 'Patient', 'patient-001')).toHaveLength(1)
    expect(new OutboxRepository(database).list(repositoryContext)).toHaveLength(1)
    expect(new AuditQuery(database).list(repositoryContext)).toHaveLength(1)
    expect(fhirRepository.search(
      repositoryContext,
      'AuditEvent',
      new URLSearchParams('_total=accurate'),
    )).toMatchObject({
      resources: [{ outcome: { code: { code: '0' } } }],
      total: 1,
    })
    expect(() => execute('合成患者乙')).toThrowError(CommandConflictError)
    database.close()
  })

  it('validates a persisted idempotent response with the command data schema before replay', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-response-schema-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'command-response-schema',
      scenarioRunId: 'run-001',
      workspaceName: '合成响应校验工作区',
    })
    const executor = new CommandExecutor(database, new FhirRepository(database))
    const invocation = {
      context: {
        ...repositoryContext,
        actorId: 'actor-registrar',
        roleCode: 'registrar',
        scenarioRunId: 'run-001',
      },
      dataSchema: z.object({ patientId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'response-schema-001',
      input: { patientId: 'patient-001' },
      operation: 'patient.create-synthetic',
    }
    const execute = () => executor.execute(invocation, () => ({
      data: { patientId: 'patient-001' },
      effects: [],
    }))

    execute()
    database.driver.prepare(`
      UPDATE command_receipt SET response_json = json_set(response_json, '$.data', json('{"wrong":true}'))
      WHERE workspace_id = ? AND epoch = ? AND operation = ? AND idempotency_key = ?
    `).run('workspace-001', 'epoch-001', 'patient.create-synthetic', 'response-schema-001')

    expect(() => execute()).toThrow(z.ZodError)
    database.close()
  })

  it('redacts a one-time credential receipt and rejects replay without reissuing it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-one-time-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'command-one-time-credential',
      scenarioRunId: 'run-001',
      workspaceName: '合成一次性凭据工作区',
    })
    const executor = new CommandExecutor(database, new FhirRepository(database))
    const invocation = {
      context: {
        ...repositoryContext,
        actorId: 'actor-administrator',
        roleCode: 'administrator',
        scenarioRunId: 'run-001',
      },
      dataSchema: z.object({ credentialId: z.string(), token: z.string() }),
      expectedVersions: {},
      idempotencyKey: 'one-time-credential-001',
      input: { name: 'Synthetic task credential' },
      operation: 'agent-grant.create',
      replay: 'reject' as const,
      storedResponse: (response: { data: { credentialId: string; token: string } }) => ({
        ...response,
        data: { credentialId: response.data.credentialId },
      }),
    }
    let executions = 0
    const execute = () => executor.execute(invocation, () => {
      executions += 1
      return {
        data: { credentialId: 'credential-001', token: 'raw-task-token' },
        effects: [],
      }
    })

    expect(execute().data.token).toBe('raw-task-token')
    const persisted = database.driver.prepare(`
      SELECT response_json FROM command_receipt
      WHERE workspace_id = ? AND epoch = ? AND operation = ? AND idempotency_key = ?
    `).get(
      'workspace-001',
      'epoch-001',
      'agent-grant.create',
      'one-time-credential-001',
    ) as { response_json: string }
    expect(persisted.response_json).not.toContain('raw-task-token')
    expect(() => execute()).toThrow(CommandConflictError)
    expect(executions).toBe(1)
    database.close()
  })

  it('rolls back every business effect while retaining a failed audit attempt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-rollback-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'outpatient-fever-001',
      scenarioRunId: 'run-001',
      workspaceName: '合成医院工作区',
    })
    const fhirRepository = new FhirRepository(database)
    const executor = new CommandExecutor(database, fhirRepository)
    const context = {
      actorId: 'actor-registrar',
      roleCode: 'registrar',
      scenarioRunId: 'run-001',
      ...repositoryContext,
    }

    expect(() => executor.execute({
      context,
      dataSchema: z.object({ patientId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'rollback-001',
      input: { patientName: '合成患者回滚' },
      operation: 'registration.register',
    }, transaction => {
      transaction.fhir.create(repositoryContext, {
        resourceType: 'Patient',
        id: 'patient-rollback',
        name: [{ text: '合成患者回滚' }],
      })
      transaction.enqueue({
        dedupKey: 'rollback-outbox',
        kind: 'patient-created',
        payload: { patientId: 'patient-rollback' },
      })
      throw new Error('injected command failure')
    })).toThrow('injected command failure')

    expect(() => fhirRepository.read(repositoryContext, 'Patient', 'patient-rollback')).toThrow()
    expect(new OutboxRepository(database).list(repositoryContext)).toEqual([])
    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([{
      operation: 'registration.register',
      outcome: 'failed',
      sequence: 1,
    }])
    expect(fhirRepository.search(
      repositoryContext,
      'AuditEvent',
      new URLSearchParams('_total=accurate'),
    )).toMatchObject({
      resources: [{ outcome: { code: { code: '8' } } }],
      total: 1,
    })
    database.close()
  })

  it('isolates idempotent command results and audit projections by Workspace and Epoch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-isolation-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const contexts = [
      { epoch: 'epoch-a1', workspaceId: 'workspace-a' },
      { epoch: 'epoch-b1', workspaceId: 'workspace-b' },
    ] as const
    const workspaces = new WorkspaceRepository(database)
    for (const [index, context] of contexts.entries()) {
      workspaces.install({
        ...context,
        scenarioId: 'command-isolation',
        scenarioRunId: `run-${index + 1}`,
        workspaceName: `合成隔离工作区 ${index + 1}`,
      })
    }
    const fhir = new FhirRepository(database)
    const executor = new CommandExecutor(database, fhir)
    const execute = (context: typeof contexts[number], label: string, scenarioRunId: string) => (
      executor.execute({
        context: {
          ...context,
          actorId: 'actor-shared',
          roleCode: 'registrar',
          scenarioRunId,
        },
        dataSchema: z.object({ label: z.string().min(1) }),
        expectedVersions: {},
        idempotencyKey: 'shared-idempotency-key',
        input: { label },
        operation: 'patient.create-synthetic',
      }, transaction => {
        const patient = transaction.fhir.create(context, {
          resourceType: 'Patient',
          id: 'patient-shared-id',
          name: [{ text: label }],
        })
        return {
          data: { label },
          effects: [{
            kind: 'created' as const,
            reference: `Patient/${patient.id}`,
            versionId: patient.meta?.versionId ?? '1',
          }],
        }
      })
    )

    const resultA = execute(contexts[0], '工作区甲', 'run-1')
    const resultB = execute(contexts[1], '工作区乙', 'run-2')
    expect(execute(contexts[0], '工作区甲', 'run-1')).toEqual(resultA)
    expect(execute(contexts[1], '工作区乙', 'run-2')).toEqual(resultB)
    expect(resultA.data).toEqual({ label: '工作区甲' })
    expect(resultB.data).toEqual({ label: '工作区乙' })
    for (const context of contexts) {
      expect(new AuditQuery(database).list(context)).toHaveLength(1)
      expect(fhir.search(
        context,
        'AuditEvent',
        new URLSearchParams('_total=accurate'),
      )).toMatchObject({ total: 1 })
    }
    database.close()
  })

  it('preserves the inactive-context error and records a late command against a known closed Epoch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-old-epoch-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'outpatient-fever-001',
      scenarioRunId: 'run-001',
      workspaceName: '合成医院工作区',
    })
    database.driver.prepare(`
      UPDATE scenario_run SET status = 'closed', completed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
    `).run('2026-08-24T01:01:00.000Z', 'workspace-001', 'epoch-001', 'run-001')
    database.driver.prepare(`
      UPDATE workspace_epoch SET state = 'closed', closed_at = ?
      WHERE workspace_id = ? AND epoch = ?
    `).run('2026-08-24T01:01:00.000Z', 'workspace-001', 'epoch-001')
    const fhirRepository = new FhirRepository(database)
    const executor = new CommandExecutor(database, fhirRepository, {
      now: () => new Date('2026-08-24T01:02:00.000Z'),
    })

    expect(() => executor.execute({
      context: {
        ...repositoryContext,
        actorId: 'actor-lis-system',
        roleCode: 'lis-system',
        scenarioRunId: 'run-001',
      },
      dataSchema: z.object({ accepted: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'late-lis-result-001',
      input: { serviceRequestId: 'service-request-001' },
      operation: 'lis.process-order',
    }, () => ({ data: { accepted: true }, effects: [] }))).toThrowError(WorkspaceContextError)
    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([{
      operation: 'lis.process-order',
      outcome: 'failed',
      sequence: 1,
    }])
    expect(fhirRepository.search(
      repositoryContext,
      'AuditEvent',
      new URLSearchParams('_total=accurate'),
    )).toMatchObject({ total: 1 })
    database.close()
  })

  it('persists and projects agentGrantId into command receipts, audit logs, FHIR AuditEvent, and Provenance without impersonating practitioners', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-agent-grant-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'agent-grant-audit',
      scenarioRunId: 'run-001',
      workspaceName: '智能体授权追踪工作区',
    })
    const fhirRepository = new FhirRepository(database, {
      now: () => new Date('2026-12-07T02:00:00.000Z'),
    })
    fhirRepository.create(repositoryContext, {
      resourceType: 'Organization',
      id: 'organization-clinmesh',
      name: '合成医院',
    })
    fhirRepository.create(repositoryContext, {
      resourceType: 'Practitioner',
      id: 'practitioner-outpatient-doctor',
      name: [{ text: '合成门诊医生' }],
    })
    fhirRepository.create(repositoryContext, {
      resourceType: 'Encounter',
      id: 'encounter-001',
      status: 'in-progress',
    })
    const executor = new CommandExecutor(database, fhirRepository, {
      now: () => new Date('2026-12-07T02:00:00.000Z'),
    })
    const grantId = '55555555-5555-4555-8555-555555555555'
    const agentContext = {
      ...repositoryContext,
      actorId: 'agent-actor-eval-1',
      agentGrantId: grantId,
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run-001',
    }

    const result = executor.execute({
      context: agentContext,
      dataSchema: z.object({ provenanceId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'agent-grant-write-001',
      input: { note: 'Synthetic evaluation write' },
      operation: 'encounter.confirm-diagnosis',
    }, (transaction) => {
      const provenance = transaction.fhir.createImmutable(agentContext, {
        resourceType: 'Provenance',
        id: 'prov-agent-grant-1',
        recorded: '2026-12-07T02:00:00.000Z',
        target: [{ reference: 'Encounter/encounter-001' }],
        agent: provenanceAgents(agentContext, 'Diagnosis confirmer'),
      })
      return {
        data: { provenanceId: provenance.id },
        effects: [{
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        }],
      }
    })

    expect(executor.readReceipt(agentContext, 'encounter.confirm-diagnosis', 'agent-grant-write-001')).toEqual({
      agentGrantId: grantId,
      idempotencyKey: 'agent-grant-write-001',
      operationId: 'encounter.confirm-diagnosis',
      response: result,
      status: 'completed',
    })
    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([{
      actorId: 'agent-actor-eval-1',
      agentGrantId: grantId,
      auditId: result.auditId,
      operation: 'encounter.confirm-diagnosis',
      outcome: 'success',
    }])

    const auditEvent = fhirRepository.read(repositoryContext, 'AuditEvent', result.auditId)
    expect(auditEvent).toMatchObject({
      agent: [
        {
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id',
            valueString: grantId,
          }],
          requestor: true,
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'agent-actor-eval-1',
            },
          },
        },
        {
          requestor: false,
          type: { text: 'Acting practitioner' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/practitioner',
              value: 'practitioner-outpatient-doctor',
            },
          },
        },
      ],
    })

    const provenance = fhirRepository.read(repositoryContext, 'Provenance', 'prov-agent-grant-1')
    expect(provenance).toMatchObject({
      agent: [
        {
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id',
            valueString: grantId,
          }],
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'agent-actor-eval-1',
            },
          },
        },
        {
          type: { text: 'Acting practitioner' },
          who: { reference: 'Practitioner/practitioner-outpatient-doctor' },
        },
      ],
    })

    executor.auditRead(agentContext, 'doctor.case.read', { caseId: 'case-1' }, 'success')
    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([
      { actorId: 'agent-actor-eval-1', agentGrantId: grantId, operation: 'encounter.confirm-diagnosis' },
      { actorId: 'agent-actor-eval-1', agentGrantId: grantId, operation: 'doctor.case.read' },
    ])

    database.close()
  })

  it('falls back cleanly on pre-0133 schemas without PRAGMA probes and seamlessly uses agent_grant_id once upgraded', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-pre-0133-'))
    temporaryDirectories.push(directory)
    const pre0133Migrations = join(directory, 'pre-0133-migrations')
    await mkdir(pre0133Migrations)
    const migrationFiles = (await readdir('drizzle')).filter(
      file => file.endsWith('.sql') && file < '0133_agent-grant-purpose.sql',
    )
    await Promise.all(
      migrationFiles.map(file => copyFile(join('drizzle', file), join(pre0133Migrations, file))),
    )

    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database, pre0133Migrations)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'pre-0133-fallback',
      scenarioRunId: 'run-001',
      workspaceName: '旧版升级回退工作区',
    })
    const executor = new CommandExecutor(database, new FhirRepository(database), { businessClock: createBusinessClock({ mode: 'wall', now: () => new Date(0) }) })
    const humanContext = {
      ...repositoryContext,
      actorId: 'actor-registrar',
      practitionerRoleId: 'role-registrar',
      roleCode: 'registrar',
      scenarioRunId: 'run-001',
    }

    const legacyResult = executor.execute({
      context: humanContext,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'legacy-write-001',
      input: { step: 'before-0133' },
      operation: 'patient.create-synthetic',
    }, () => ({ data: { ok: true }, effects: [] }))

    expect(executor.readReceipt(humanContext, 'patient.create-synthetic', 'legacy-write-001')).toEqual({
      idempotencyKey: 'legacy-write-001',
      operationId: 'patient.create-synthetic',
      response: legacyResult,
      status: 'completed',
    })

    const grantId = '66666666-6666-4666-8666-666666666666'
    const agentContext = {
      ...humanContext,
      actorId: 'agent-actor-pre-0133',
      agentGrantId: grantId,
    }
    expect(() => executor.execute({
      context: agentContext,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'agent-write-before-0133',
      input: { step: 'blocked-before-0133' },
      operation: 'patient.create-synthetic',
    }, () => ({ data: { ok: true }, effects: [] }))).toThrow(/audit attempt could not be persisted/)

    expect(applyMigrations(database).applied).toEqual([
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

    const upgradedResult = executor.execute({
      context: agentContext,
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: 'agent-write-after-0133',
      input: { step: 'after-0133' },
      operation: 'patient.create-synthetic',
    }, () => ({ data: { ok: true }, effects: [] }))

    expect(executor.readReceipt(agentContext, 'patient.create-synthetic', 'agent-write-after-0133')).toEqual({
      agentGrantId: grantId,
      idempotencyKey: 'agent-write-after-0133',
      operationId: 'patient.create-synthetic',
      response: upgradedResult,
      status: 'completed',
    })
    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([
      { actorId: 'actor-registrar', operation: 'patient.create-synthetic', outcome: 'success' },
      { actorId: 'agent-actor-pre-0133', agentGrantId: grantId, operation: 'patient.create-synthetic', outcome: 'success' },
    ])

    database.close()
  })

  it('defaults omitted ActorContext.actorKind to human and records system actor and system role in AuditEvent, AuditQuery, and Provenance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-system-actor-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'outpatient-fever-001',
      scenarioRunId: 'run-001',
      workspaceName: '合成医院工作区',
    })
    const fhirRepository = new FhirRepository(database)
    fhirRepository.create(repositoryContext, {
      resourceType: 'Organization',
      id: 'organization-clinmesh',
      name: '合成市立医院',
    })
    fhirRepository.create(repositoryContext, {
      resourceType: 'DiagnosticReport',
      id: 'dr-001',
      status: 'final',
      code: { text: '血常规' },
    })
    const executor = new CommandExecutor(database, fhirRepository, {
      now: () => new Date('2026-12-07T03:00:00.000Z'),
    })

    expect(resolveActorKind({})).toBe('human')
    expect(resolveActorKind({ actorKind: 'agent' })).toBe('agent')
    expect(resolveActorKind({ actorKind: 'system' })).toBe('system')

    const systemContext = {
      ...repositoryContext,
      actorId: 'actor-lis-system',
      actorKind: 'system' as const,
      organizationId: 'organization-clinmesh',
      roleCode: 'lis-system',
      scenarioRunId: 'run-001',
    }

    const result = executor.execute({
      context: systemContext,
      dataSchema: z.object({ provenanceId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'system-lis-report-001',
      input: { requestId: 'lab-req-001' },
      operation: 'laboratory-request.report',
    }, (transaction) => {
      const provenance = transaction.fhir.createImmutable(systemContext, {
        resourceType: 'Provenance',
        id: 'prov-system-lis-1',
        recorded: '2026-12-07T03:00:00.000Z',
        target: [{ reference: 'DiagnosticReport/dr-001' }],
        agent: provenanceAgents(systemContext, 'Laboratory report issuer'),
      })
      return {
        data: { provenanceId: provenance.id },
        effects: [{
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        }],
      }
    })

    expect(new AuditQuery(database).list(repositoryContext)).toMatchObject([{
      actorId: 'actor-lis-system',
      auditId: result.auditId,
      operation: 'laboratory-request.report',
      outcome: 'success',
      roleCode: 'lis-system',
    }])

    expect(fhirRepository.read(repositoryContext, 'AuditEvent', result.auditId)).toMatchObject({
      agent: [{
        requestor: true,
        role: [{
          coding: [{
            code: 'lis-system',
            display: 'lis-system',
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/system-role',
          }],
          text: 'lis-system',
        }],
        type: { text: 'Authenticated actor' },
        who: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
            value: 'actor-lis-system',
          },
        },
      }],
    })

    expect(fhirRepository.read(repositoryContext, 'Provenance', 'prov-system-lis-1')).toMatchObject({
      agent: [{
        onBehalfOf: { reference: 'Organization/organization-clinmesh' },
        role: [
          {
            coding: [{
              code: 'lis-system',
              display: 'lis-system',
              system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/system-role',
            }],
            text: 'lis-system',
          },
          { text: 'Laboratory report issuer' },
        ],
        type: { text: 'Authenticated actor' },
        who: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
            value: 'actor-lis-system',
          },
        },
      }],
    })

    // Non-system actor without practitionerId (e.g., background publisher running as administrator)
    // must NOT be tagged under CodeSystem/system-role.
    const adminNoPractitionerContext = {
      ...repositoryContext,
      actorId: 'actor-administrator',
      organizationId: 'organization-clinmesh',
      roleCode: 'administrator',
      scenarioRunId: 'run-001',
    }
    const adminResult = executor.execute({
      context: adminNoPractitionerContext,
      dataSchema: z.object({ provenanceId: z.string().min(1) }),
      expectedVersions: {},
      idempotencyKey: 'admin-no-practitioner-001',
      input: { jobId: 'pub-001' },
      operation: 'laboratory-service.publish',
    }, (transaction) => {
      const provenance = transaction.fhir.createImmutable(adminNoPractitionerContext, {
        resourceType: 'Provenance',
        id: 'prov-admin-no-practitioner-1',
        recorded: '2026-12-07T03:00:00.000Z',
        target: [{ reference: 'DiagnosticReport/dr-001' }],
        agent: provenanceAgents(adminNoPractitionerContext, 'Laboratory catalog publisher'),
      })
      return {
        data: { provenanceId: provenance.id },
        effects: [{
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        }],
      }
    })

    const adminAuditEvent = fhirRepository.read(repositoryContext, 'AuditEvent', adminResult.auditId)
    expect(adminAuditEvent).toMatchObject({
      agent: [{
        requestor: true,
        role: [{ text: 'administrator' }],
        type: { text: 'Authenticated actor' },
        who: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
            value: 'actor-administrator',
          },
        },
      }],
    })
    expect(JSON.stringify(adminAuditEvent)).not.toContain('CodeSystem/system-role')

    const adminProvenance = fhirRepository.read(repositoryContext, 'Provenance', 'prov-admin-no-practitioner-1')
    expect(adminProvenance).toMatchObject({
      agent: [{
        onBehalfOf: { reference: 'Organization/organization-clinmesh' },
        role: [
          { text: 'administrator' },
          { text: 'Laboratory catalog publisher' },
        ],
        type: { text: 'Authenticated actor' },
        who: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
            value: 'actor-administrator',
          },
        },
      }],
    })
    expect(JSON.stringify(adminProvenance)).not.toContain('CodeSystem/system-role')

    database.close()
  })

  it('enforces authorizeSystemOperation fail-closed before starting a transaction or invoking handlers when actorKind is system', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-command-system-authz-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
    })
    applyMigrations(database)
    const repositoryContext = { epoch: 'epoch-001', workspaceId: 'workspace-001' }
    new WorkspaceRepository(database).install({
      ...repositoryContext,
      scenarioId: 'outpatient-fever-001',
      scenarioRunId: 'run-001',
      workspaceName: '合成系统主体鉴权工作区',
    })
    const fhirRepository = new FhirRepository(database)
    const executor = new CommandExecutor(database, fhirRepository, {
      authorizeSystemOperation: ({ actor, operation }) => {
        assertSystemActorOperationAllowed(actor, operation)
      },
      now: () => new Date('2026-12-08T03:00:00.000Z'),
    })

    const lisActor = {
      ...repositoryContext,
      actorId: 'actor-lis-system',
      actorKind: 'system' as const,
      organizationId: 'organization-clinmesh',
      roleCode: 'lis-system',
      scenarioRunId: 'run-001',
    }

    // 1. Allowlisted LIS operation succeeds cleanly.
    const allowed = executor.execute({
      context: lisActor,
      dataSchema: z.object({ ok: z.literal(true) }),
      expectedVersions: {},
      idempotencyKey: 'sys-authz-allow-1',
      input: { requestId: 'req-1' },
      operation: 'laboratory-request.report',
    }, () => ({
      data: { ok: true as const },
      effects: [],
    }))
    expect(allowed.data.ok).toBe(true)

    // 2. Un-allowlisted operations (clinical command, cross-modality report, or mismatched roleCode) fail closed
    //    BEFORE BEGIN IMMEDIATE, invocation.authorize, or handler execution!
    let authorizeCalls = 0
    let handlerCalls = 0
    const forbiddenCases = [
      { actor: lisActor, operation: 'outpatient.order.cancel', key: 'sys-authz-deny-1' },
      { actor: lisActor, operation: 'imaging-request.report', key: 'sys-authz-deny-2' },
      { actor: { ...lisActor, roleCode: 'ris-system' }, operation: 'laboratory-request.report', key: 'sys-authz-deny-3' },
      { actor: { ...lisActor, actorId: 'actor-rogue-system' }, operation: 'laboratory-request.report', key: 'sys-authz-deny-4' },
    ] as const

    for (const testCase of forbiddenCases) {
      expect(() => executor.execute({
        authorize: () => { authorizeCalls += 1 },
        context: testCase.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: testCase.key,
        input: {},
        operation: testCase.operation,
      }, () => {
        handlerCalls += 1
        return { data: { ok: true as const }, effects: [] }
      })).toThrow(expect.toSatisfy((error: unknown) => (
        error instanceof IdentityError
        && error.code === 'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED'
        && error.status === 403
      )))
      expect(database.driver.inTransaction).toBe(false)
    }
    expect(authorizeCalls).toBe(0)
    expect(handlerCalls).toBe(0)

    // 2b. Omitted actorKind + system roleCode, and spoofed actorKind: 'human' + system roleCode,
    //     MUST also hit authorizeSystemOperation before BEGIN IMMEDIATE (closing actorKind bypasses).
    const execSpy = vi.spyOn(database.driver, 'exec')
    const omittedKindLisActor = {
      ...repositoryContext,
      actorId: 'actor-lis-system',
      organizationId: 'organization-clinmesh',
      roleCode: 'lis-system',
      scenarioRunId: 'run-001',
    }
    const spoofedHumanLisActor = {
      ...omittedKindLisActor,
      actorKind: 'human' as const,
    }

    const bypassForbiddenCases = [
      { actor: omittedKindLisActor, operation: 'outpatient.order.cancel', key: 'sys-authz-omit-deny-1' },
      { actor: spoofedHumanLisActor, operation: 'laboratory-request.report', key: 'sys-authz-spoof-deny-1' },
      { actor: spoofedHumanLisActor, operation: 'outpatient.order.cancel', key: 'sys-authz-spoof-deny-2' },
    ] as const
    for (const testCase of bypassForbiddenCases) {
      execSpy.mockClear()
      expect(() => executor.execute({
        authorize: () => { authorizeCalls += 1 },
        context: testCase.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: testCase.key,
        input: {},
        operation: testCase.operation,
      }, () => {
        handlerCalls += 1
        return { data: { ok: true as const }, effects: [] }
      })).toThrow(expect.toSatisfy((error: unknown) => (
        error instanceof IdentityError
        && error.code === 'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED'
        && error.status === 403
      )))
      expect(execSpy).not.toHaveBeenCalled()
      expect(database.driver.inTransaction).toBe(false)
    }
    expect(authorizeCalls).toBe(0)
    expect(handlerCalls).toBe(0)

    // Omitted actorKind with a valid allowlisted LIS operation still succeeds (matches assertSystemActorOperationAllowed).
    const omittedKindAllowed = executor.execute({
      context: omittedKindLisActor,
      dataSchema: z.object({ ok: z.literal(true) }),
      expectedVersions: {},
      idempotencyKey: 'sys-authz-omit-allow-1',
      input: { requestId: 'req-omit-1' },
      operation: 'laboratory-request.report',
    }, () => ({
      data: { ok: true as const },
      effects: [],
    }))
    expect(omittedKindAllowed.data.ok).toBe(true)

    // 2c. replayIfExists() rejects unauthorized system actors BEFORE BEGIN IMMEDIATE
    //     (including spoofed actorKind: 'human' + system roleCode even when a receipt exists for that key!).
    const replayForbiddenCases = [
      { actor: lisActor, operation: 'outpatient.order.cancel', key: 'sys-replay-deny-1', input: {} },
      { actor: omittedKindLisActor, operation: 'outpatient.order.cancel', key: 'sys-replay-deny-2', input: {} },
      { actor: spoofedHumanLisActor, operation: 'laboratory-request.report', key: 'sys-authz-allow-1', input: { requestId: 'req-1' } },
    ] as const
    for (const testCase of replayForbiddenCases) {
      execSpy.mockClear()
      expect(() => executor.replayIfExists({
        context: testCase.actor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: testCase.key,
        input: testCase.input,
        operation: testCase.operation,
      })).toThrow(expect.toSatisfy((error: unknown) => (
        error instanceof IdentityError
        && error.code === 'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED'
        && error.status === 403
      )))
      expect(execSpy).not.toHaveBeenCalled()
      expect(database.driver.inTransaction).toBe(false)
    }
    execSpy.mockRestore()

    // 3. Human actor with the same operation is unaffected by the system-actor allowlist.
    const humanRes = executor.execute({
      context: {
        ...repositoryContext,
        actorId: 'actor-outpatient-doctor',
        actorKind: 'human',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'run-001',
      },
      dataSchema: z.object({ ok: z.literal(true) }),
      expectedVersions: {},
      idempotencyKey: 'human-authz-ok-1',
      input: {},
      operation: 'outpatient.order.cancel',
    }, () => ({
      data: { ok: true as const },
      effects: [],
    }))
    expect(humanRes.data.ok).toBe(true)

    database.close()
  })
})
