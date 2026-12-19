import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  correctImagingReportResponseSchema,
  correctLaboratoryReportResponseSchema,
  correctPathologyReportResponseSchema,
  doctorCaseDetailSchema,
  issueImagingRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryServiceSnapshotSchema,
} from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AuditQuery, WorkspaceRepository, commandRequestHash } from '../src/kernel/index.ts'
import { ModelTaskOutcomeUnknownError } from '../src/modules/agent-runtime/index.ts'
import {
  IdentityError,
  provisionWorkspaceDiagnosticSystemActors,
} from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  caseBundle,
  createImagingRuntime,
  generateCase,
  lungCancer,
  mutation,
  prepareImaging,
  signIn,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import { breastCaseBundle, preparePathology } from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'

type Runtime = Awaited<ReturnType<typeof createClinMeshRuntime>>

const massCt = 'synthetic-mass-ct'
const massRadiograph = 'synthetic-mass-radiograph'
const luminalSlide = 'synthetic-slide-luminal'

const imagingMatching = {
  codeSystem: snomed,
  profiles: [{
    ageRange: [40, 79],
    assets: { 'chest-ct-plain': massCt, 'chest-radiograph': massRadiograph },
    conditionCodes: [lungCancer.code],
    finding: 'positive',
    id: 'lung-mass-male',
    label: '肺部单发肿块（成年男性）',
    sex: 'male',
  }],
  ruleVersion: 1,
  schemaVersion: 1,
  sourceExamCodes: {},
  uncoveredConditions: [],
}

function expectIdentityError(code: IdentityError['code'], status: 401 | 403 | 404) {
  return (error: unknown) => {
    expect(error).toBeInstanceOf(IdentityError)
    if (!(error instanceof IdentityError)) return false
    expect(error.code).toBe(code)
    expect(error.status).toBe(status)
    return true
  }
}

async function dispatchAll(runtime: Runtime): Promise<void> {
  while (await runtime.dispatcher.dispatchOnce() !== undefined) {
    // Drain queued outbox events deterministically.
  }
}

async function doctorCaseDetail(runtime: Runtime, doctorCookie: string, caseId: string) {
  const response = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
    headers: { cookie: doctorCookie },
  })
  expect(response.status).toBe(200)
  return doctorCaseDetailSchema.parse(await response.json())
}

function seedOutpatientWbcLabService(runtime: Runtime): string {
  const concept = {
    id: 'loinc:synthetic:6690-2',
    system: 'http://loinc.org',
    code: '6690-2',
    display: '白细胞计数',
    version: '2.83',
    sourceLocator: 'synthetic:loinc:6690-2',
  }
  const labService = laboratoryServiceSnapshotSchema.parse({
    id: 'sys-principal-wbc',
    version: 1,
    serviceKind: 'laboratory',
    doctorOrderable: true,
    localCode: 'SYS-WBC',
    nameZh: '合成白细胞计数',
    referenceConcept: concept,
    referenceReleaseId: 'synthetic-laboratory-release',
    componentServiceIds: [],
    executingDepartmentId: 'department-laboratory',
    allowedIndicationCodes: ['clinical-assessment'],
    specimen: { code: '119297000', display: '血液标本' },
    tatMinutes: 20,
    priceFen: 800,
    reportDefinition: {
      conclusionTemplate: '白细胞计数结果已完成。',
      results: [{
        referenceConcept: concept,
        valueType: 'quantity',
        referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
        unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
      }],
    },
  })
  runtime.database.driver.prepare(
    'INSERT INTO hospital_service_catalog(workspace_id,epoch,service_id,code,name_zh,name_en,version,active,config_json) VALUES(?,?,?,?,?,?,1,1,?)',
  ).run(
    'workspace-demo',
    'epoch-1',
    labService.id,
    labService.localCode,
    labService.nameZh,
    labService.nameZh,
    JSON.stringify({
      laboratoryService: labService,
      billingUnit: { display: '项目' },
      availableScopes: ['outpatient', 'inpatient'],
      chargeDefinition: { id: 'sys-wbc-charge-def', currency: 'CNY', priceFen: 800 },
    }),
  )
  return labService.id
}

function caseBundleWithWbc(name: string) {
  const bundle = caseBundle({
    gender: 'male',
    index: [{ ...lungCancer, resourceType: 'Condition' }],
    name,
  })
  return {
    ...bundle,
    entry: [
      ...bundle.entry,
      {
        fullUrl: 'urn:uuid:index-wbc-obs',
        resource: {
          code: { coding: [{ code: '6690-2', display: 'Leukocytes [#/volume] in Blood by Automated count', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:10:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'index-wbc-obs',
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: {
            code: '10*9/L',
            system: 'http://unitsofmeasure.org',
            unit: '10*9/L',
            value: 11.2,
          },
        },
      },
    ],
  }
}

describe('System principals, background auto-reporting, and administrator report correction HTTP contracts', () => {
  const runtimes: Runtime[] = []
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { force: true, recursive: true })))
  })

  it('resolves active system principals without PractitionerRole bindings, populates actorKind across human/agent/system, and rejects unauthorized or inactive principals', async () => {
    const created = await createImagingRuntime([caseBundleWithWbc('系统主体校验患者')], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    const { runtime } = created

    // 1. Fresh workspace has the 4 active workspace system principals provisioned (3 diagnostic + system-background)
    const provisionedSystemActors = z.array(z.object({
      actor_id: z.string(),
      kind: z.string(),
      status: z.string(),
    })).parse(runtime.database.driver.prepare(`
      SELECT actor_id, kind, status
      FROM workspace_actor
      WHERE workspace_id = 'workspace-demo' AND kind = 'system'
      ORDER BY actor_id
    `).all())
    expect(provisionedSystemActors).toEqual([
      { actor_id: 'actor-lis-system', kind: 'system', status: 'active' },
      { actor_id: 'actor-pathology-system', kind: 'system', status: 'active' },
      { actor_id: 'actor-previsit-intake-system', kind: 'system', status: 'active' },
      { actor_id: 'actor-ris-system', kind: 'system', status: 'active' },
      { actor_id: 'actor-system-background', kind: 'system', status: 'active' },
      { actor_id: 'system:followup', kind: 'system', status: 'active' },
      { actor_id: 'system:patient-channel', kind: 'system', status: 'active' },
      { actor_id: 'system:simulation-cashier', kind: 'system', status: 'active' },
      { actor_id: 'system:simulation-registrar', kind: 'system', status: 'active' },
      { actor_id: 'system:simulation-triage', kind: 'system', status: 'active' },
    ])

    // Confirm system principals have NO practitioner_role_binding entries
    const systemRoleBindings = z.object({ count: z.number().int() }).parse(runtime.database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM practitioner_role_binding
      WHERE role_code IN ('lis-system', 'ris-system', 'pathology-system', 'system-background')
    `).get())
    expect(systemRoleBindings.count).toBe(0)

    // 2. Identity fills actorKind for human, agent, and system actors
    const adminCookie = await signIn(runtime)
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    expect(adminSession.actor.actorKind).toBe('human')

    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: 'http://localhost',
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    })
    const agentClient = await runtime.identity.createAgentClient(adminHeaders, { name: 'System Principal Test Agent' }, randomUUID())
    const agentGrant = await runtime.identity.createAgentGrant(adminHeaders, {
      agentClientId: agentClient.agentClientId,
      operationIds: ['patient.search'],
      practitionerRoleId: 'practitioner-role-registrar',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, randomUUID())
    const agentActor = await runtime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${agentGrant.token}` }),
      'patient.search',
    )
    expect(agentActor.actorKind).toBe('agent')

    const lisActor = runtime.identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      operation: 'laboratory-request.report',
      resource: 'laboratory-request',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })
    expect(lisActor).toEqual({
      actorId: 'actor-lis-system',
      actorKind: 'system',
      epoch: 'epoch-1',
      organizationId: 'organization-clinmesh',
      roleCode: 'lis-system',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })

    expect(runtime.identity.resolveSystemActor({
      actorId: 'actor-ris-system',
      epoch: 'epoch-1',
      operation: 'imaging-request.report',
      resource: 'imaging-request',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })).toMatchObject({
      actorId: 'actor-ris-system',
      actorKind: 'system',
      roleCode: 'ris-system',
    })

    expect(runtime.identity.resolveSystemActor({
      actorId: 'actor-pathology-system',
      epoch: 'epoch-1',
      operation: 'pathology-request.report',
      resource: 'pathology-request',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })).toMatchObject({
      actorId: 'actor-pathology-system',
      actorKind: 'system',
      roleCode: 'pathology-system',
    })

    // 3. Deterministic rejections for allowlist violations (operation or resource)
    const callSystem = (actorId: string, operation: string, resource: string) => () => (
      runtime.identity.resolveSystemActor({
        actorId,
        epoch: 'epoch-1',
        operation,
        resource,
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      })
    )

    // Cross-modality operation denied
    expect(callSystem('actor-lis-system', 'imaging-request.report', 'imaging-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    // Admin report correction is NOT allowed for system principals
    expect(callSystem('actor-lis-system', 'laboratory-report.correct', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    // Clinical operation outside allowlist denied
    expect(callSystem('actor-ris-system', 'patient.create', 'patient'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    // Mismatched resource for an otherwise-allowed operation denied
    expect(callSystem('actor-lis-system', 'laboratory-request.report', 'imaging-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    expect(callSystem('actor-pathology-system', 'pathology-request.accept', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    // Prototype-key operations must deterministically fail with IdentityError (not TypeError)
    expect(callSystem('actor-lis-system', 'toString', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))
    expect(callSystem('actor-ris-system', 'constructor', 'imaging-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('OPERATION_NOT_ALLOWED', 403)))

    // Provisioning for a non-existent workspace must fail loudly with an SQLite FK error
    expect(() => provisionWorkspaceDiagnosticSystemActors(runtime.database, {
      workspaceId: 'workspace-does-not-exist',
    })).toThrow(/FOREIGN KEY/i)

    // 4. Deterministic rejections for missing, non-system, unregistered, disabled, or suspended principals
    expect(callSystem('actor-missing-system', 'laboratory-request.accept', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_NOT_ACTIVE', 403)))
    expect(callSystem('actor-administrator', 'laboratory-request.accept', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_NOT_ACTIVE', 403)))

    runtime.database.driver.prepare(`
      INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
      VALUES ('workspace-demo', 'actor-unregistered-system', 'system', 'active', '2026-12-07T00:00:00.000Z')
    `).run()
    expect(callSystem('actor-unregistered-system', 'laboratory-request.accept', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_NOT_ACTIVE', 403)))

    runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
    `).run()
    expect(callSystem('actor-lis-system', 'laboratory-request.accept', 'laboratory-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_NOT_ACTIVE', 403)))
    // Re-running provisioning is idempotent and never re-enables a disabled system actor
    provisionWorkspaceDiagnosticSystemActors(runtime.database, { workspaceId: 'workspace-demo' })
    expect(z.object({ status: z.string() }).parse(runtime.database.driver.prepare(`
      SELECT status FROM workspace_actor
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
    `).get()).status).toBe('disabled')

    runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'suspended'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-ris-system'
    `).run()
    expect(callSystem('actor-ris-system', 'imaging-request.accept', 'imaging-request'))
      .toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_NOT_ACTIVE', 403)))
  })

  it('executes background laboratory auto-reporting through the system principal entry and blocks processing when actor-lis-system is disabled', async () => {
    const created = await createImagingRuntime([caseBundleWithWbc('检验系统主体患者')], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    const { runtime } = created

    const labServiceId = seedOutpatientWbcLabService(runtime)
    const administrator = await signIn(runtime)
    const syntheticCaseId = await generateCase(runtime, administrator)
    const visit = await startConsultation(runtime, administrator, syntheticCaseId)
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, visit.doctor, visit.outpatientCaseId)
    await dispatchAll(runtime)

    // Save draft and issue laboratory request
    const draftRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { catalogItemId: labServiceId, expectedDraftVersion: 0, indicationCode: 'clinical-assessment' },
      }, 'PUT'),
    )
    expect(draftRes.status).toBe(200)
    const draft = laboratoryRequestDraftResponseSchema.parse(await draftRes.json()).data

    const issueRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: draft.draftVersion },
      }),
    )
    expect(issueRes.status).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await issueRes.json()).data.request
    await payOutpatientInvestigation(runtime, {
      caseId: visit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: issued.billing!.chargeItemId,
    })

    // Disable actor-lis-system before outbox dispatch: background auto-reporting must be deterministically blocked
    runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
    `).run()
    const blockedEvent = await runtime.dispatcher.dispatchOnce({ kinds: ['laboratory.accept-request'] })
    expect(blockedEvent).toBeDefined()
    expect(blockedEvent!.status).not.toBe('completed')
    const afterBlocked = (await doctorCaseDetail(runtime, visit.doctor, visit.outpatientCaseId))
      .laboratoryRequests!.requests.find(item => item.id === issued.id)!
    expect(afterBlocked.status).toBe('issued')
    expect(afterBlocked.report).toBeUndefined()

    // Re-activate actor-lis-system and make queued event immediately claimable
    runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
    `).run()
    runtime.database.driver.prepare(`
      UPDATE outbox_event SET next_attempt_at = '2000-01-01T00:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND kind = 'laboratory.accept-request'
    `).run()
    await dispatchAll(runtime)

    const reported = (await doctorCaseDetail(runtime, visit.doctor, visit.outpatientCaseId))
      .laboratoryRequests!.requests.find(item => item.id === issued.id)!
    expect(reported.status).toBe('reported')
    expect(reported.report).toBeDefined()

    // AuditQuery, command_receipt, AuditEvent, and Provenance all attribute auto-reporting to actor-lis-system / lis-system
    const labAudits = new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).filter(entry => [
      'laboratory-request.accept',
      'laboratory-request.start',
      'laboratory-request.report',
    ].includes(entry.operation))
    expect(labAudits.map(entry => [entry.operation, entry.actorId, entry.roleCode, entry.outcome])).toEqual([
      ['laboratory-request.accept', 'actor-lis-system', 'lis-system', 'success'],
      ['laboratory-request.start', 'actor-lis-system', 'lis-system', 'success'],
      ['laboratory-request.report', 'actor-lis-system', 'lis-system', 'success'],
    ])

    const reportReceipt = z.object({
      actor_id: z.string(),
      practitioner_role_id: z.string().nullable(),
      status: z.string(),
    }).parse(runtime.database.driver.prepare(`
      SELECT actor_id, practitioner_role_id, status
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND operation = 'laboratory-request.report'
    `).get())
    expect(reportReceipt).toEqual({
      actor_id: 'actor-lis-system',
      practitioner_role_id: null,
      status: 'completed',
    })

    const reportProvenanceBundle = fhirBundleSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent(`DiagnosticReport/${reported.report!.diagnosticReportId}`)}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(reportProvenanceBundle.entry).toHaveLength(1)
    expect(reportProvenanceBundle.entry![0]!.resource).toMatchObject({
      agent: [{
        onBehalfOf: { reference: 'Organization/organization-clinmesh' },
        role: expect.arrayContaining([
          expect.objectContaining({
            coding: [expect.objectContaining({ code: 'lis-system', display: 'lis-system' })],
            text: 'lis-system',
          }),
        ]),
        type: { text: 'Authenticated actor' },
        who: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
            value: 'actor-lis-system',
          },
        },
      }],
    })
  })

  it('executes background imaging and pathology auto-reporting through actor-ris-system and actor-pathology-system with system role attribution', async () => {
    // Part A: Imaging (actor-ris-system / ris-system)
    const imagingCreated = await createImagingRuntime([caseBundleWithWbc('放射系统主体患者')], { persona: true })
    temporaryDirectories.push(imagingCreated.directory)
    runtimes.push(imagingCreated.runtime)
    await installSyntheticImagingAssets({
      assetDirectory: imagingCreated.assetDirectory,
      assets: [
        { assetId: massCt, examCode: 'chest-ct-plain' },
        { assetId: massRadiograph, examCode: 'chest-radiograph' },
      ],
      catalogDirectory: imagingCreated.catalogDirectory,
      matching: imagingMatching,
    })
    const imgAdmin = await signIn(imagingCreated.runtime)
    const imgCaseId = await generateCase(imagingCreated.runtime, imgAdmin)
    await prepareImaging(imagingCreated.runtime, imgAdmin, [imgCaseId])
    const imgVisit = await startConsultation(imagingCreated.runtime, imgAdmin, imgCaseId)
    const imgGate = await satisfyOutpatientOrderPrerequisites(imagingCreated.runtime, imgVisit.doctor, imgVisit.outpatientCaseId)
    await dispatchAll(imagingCreated.runtime)

    expect((await imagingCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/draft`,
      mutation(imgVisit.doctor, {
        expectedVersions: { [`Encounter/${imgVisit.encounterId}`]: imgGate.encounterVersion },
        input: { expectedDraftVersion: 0, indication: '评估肺部结节', serviceId: 'imaging-chest-radiograph' },
      }, 'PUT'),
    )).status).toBe(200)
    const imgIssueRes = await imagingCreated.runtime.app.request(
      `/api/his/v1/encounters/${imgVisit.encounterId}/imaging-request/actions/issue`,
      mutation(imgVisit.doctor, {
        expectedVersions: { [`Encounter/${imgVisit.encounterId}`]: imgGate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )
    expect(imgIssueRes.status).toBe(200)
    const imgIssued = issueImagingRequestResponseSchema.parse(await imgIssueRes.json()).data.request
    await payOutpatientInvestigation(imagingCreated.runtime, {
      caseId: imgVisit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: imgIssued.billing!.chargeItemId,
    })
    // Disable actor-ris-system -> imaging auto-reporting must be blocked
    imagingCreated.runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-ris-system'
    `).run()
    const blockedImgEvent = await imagingCreated.runtime.dispatcher.dispatchOnce({ kinds: ['imaging.accept-request'] })
    expect(blockedImgEvent?.status).not.toBe('completed')
    expect((await doctorCaseDetail(imagingCreated.runtime, imgVisit.doctor, imgVisit.outpatientCaseId))
      .imagingRequests!.requests[0]!.status).toBe('issued')
    imagingCreated.runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-ris-system'
    `).run()
    imagingCreated.runtime.database.driver.prepare(`
      UPDATE outbox_event SET next_attempt_at = '2000-01-01T00:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND kind = 'imaging.accept-request'
    `).run()
    await dispatchAll(imagingCreated.runtime)

    const imgReported = (await doctorCaseDetail(imagingCreated.runtime, imgVisit.doctor, imgVisit.outpatientCaseId))
      .imagingRequests!.requests[0]!
    expect(imgReported.status).toBe('reported')
    const imgAudits = new AuditQuery(imagingCreated.runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).filter(entry => [
      'imaging-request.accept',
      'imaging-request.start',
      'imaging-request.report',
    ].includes(entry.operation))
    expect(imgAudits.map(entry => [entry.operation, entry.actorId, entry.roleCode, entry.outcome])).toEqual([
      ['imaging-request.accept', 'actor-ris-system', 'ris-system', 'success'],
      ['imaging-request.start', 'actor-ris-system', 'ris-system', 'success'],
      ['imaging-request.report', 'actor-ris-system', 'ris-system', 'success'],
    ])
    const imgReportReceipt = z.object({
      actor_id: z.string(),
      practitioner_role_id: z.string().nullable(),
      status: z.string(),
    }).parse(imagingCreated.runtime.database.driver.prepare(`
      SELECT actor_id, practitioner_role_id, status
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND operation = 'imaging-request.report'
    `).get())
    expect(imgReportReceipt).toEqual({
      actor_id: 'actor-ris-system',
      practitioner_role_id: null,
      status: 'completed',
    })
    const imgProvenance = fhirBundleSchema.parse(await (await imagingCreated.runtime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent(`DiagnosticReport/${imgReported.report!.diagnosticReportId}`)}`,
      { headers: { cookie: imgVisit.doctor } },
    )).json())
    expect(imgProvenance.entry![0]!.resource).toMatchObject({
      agent: [{
        role: expect.arrayContaining([expect.objectContaining({ text: 'ris-system' })]),
        who: { identifier: { value: 'actor-ris-system' } },
      }],
    })

    // Part B: Pathology (actor-pathology-system / pathology-system)
    const pathCreated = await createImagingRuntime([breastCaseBundle({ name: '病理系统主体患者' })], { persona: true })
    temporaryDirectories.push(pathCreated.directory)
    runtimes.push(pathCreated.runtime)
    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: luminalSlide }],
    })
    const pathAdmin = await signIn(pathCreated.runtime)
    const pathCaseId = await generateCase(pathCreated.runtime, pathAdmin)
    await preparePathology(pathCreated.runtime, pathAdmin, [pathCaseId])
    const pathVisit = await startConsultation(pathCreated.runtime, pathAdmin, pathCaseId)
    const pathGate = await satisfyOutpatientOrderPrerequisites(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId)
    await dispatchAll(pathCreated.runtime)

    expect((await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/draft`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: {
          expectedDraftVersion: 0,
          purpose: '乳腺手术切片会诊复核',
          serviceId: 'pathology-breast-slide-consultation',
          sourceProcedureReference: 'urn:uuid:procedure-0',
        },
      }, 'PUT'),
    )).status).toBe(200)
    const pathIssueRes = await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/actions/issue`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )
    expect(pathIssueRes.status).toBe(200)
    const pathIssued = issuePathologyRequestResponseSchema.parse(await pathIssueRes.json()).data.request
    await payOutpatientInvestigation(pathCreated.runtime, {
      caseId: pathVisit.outpatientCaseId,
      category: 'pathology',
      chargeItemId: pathIssued.billing!.chargeItemId,
    })
    // Disable actor-pathology-system -> pathology auto-reporting must be blocked
    pathCreated.runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-pathology-system'
    `).run()
    const blockedPathEvent = await pathCreated.runtime.dispatcher.dispatchOnce({ kinds: ['pathology.accept-request'] })
    expect(blockedPathEvent?.status).not.toBe('completed')
    expect((await doctorCaseDetail(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId))
      .pathologyRequests!.requests[0]!.status).toBe('issued')
    pathCreated.runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-pathology-system'
    `).run()
    pathCreated.runtime.database.driver.prepare(`
      UPDATE outbox_event SET next_attempt_at = '2000-01-01T00:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND kind = 'pathology.accept-request'
    `).run()
    await dispatchAll(pathCreated.runtime)

    const pathReported = (await doctorCaseDetail(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId))
      .pathologyRequests!.requests[0]!
    expect(pathReported.status).toBe('reported')
    const pathAudits = new AuditQuery(pathCreated.runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).filter(entry => [
      'pathology-request.accept',
      'pathology-request.start',
      'pathology-request.report',
    ].includes(entry.operation))
    expect(pathAudits.map(entry => [entry.operation, entry.actorId, entry.roleCode, entry.outcome])).toEqual([
      ['pathology-request.accept', 'actor-pathology-system', 'pathology-system', 'success'],
      ['pathology-request.start', 'actor-pathology-system', 'pathology-system', 'success'],
      ['pathology-request.report', 'actor-pathology-system', 'pathology-system', 'success'],
    ])
    const pathReportReceipt = z.object({
      actor_id: z.string(),
      practitioner_role_id: z.string().nullable(),
      status: z.string(),
    }).parse(pathCreated.runtime.database.driver.prepare(`
      SELECT actor_id, practitioner_role_id, status
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND operation = 'pathology-request.report'
    `).get())
    expect(pathReportReceipt).toEqual({
      actor_id: 'actor-pathology-system',
      practitioner_role_id: null,
      status: 'completed',
    })
    const pathProvenance = fhirBundleSchema.parse(await (await pathCreated.runtime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent(`DiagnosticReport/${pathReported.report!.diagnosticReportId}`)}`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())
    expect(pathProvenance.entry![0]!.resource).toMatchObject({
      agent: [{
        role: expect.arrayContaining([expect.objectContaining({ text: 'pathology-system' })]),
        who: { identifier: { value: 'actor-pathology-system' } },
      }],
    })
  }, 30_000)

  it('executes administrator laboratory, imaging, and pathology report corrections under administrator role, preserves DiagnosticReport structure, and allows receipt lookup by administrator', async () => {
    // 1. Laboratory + Imaging in one runtime
    const created = await createImagingRuntime([caseBundleWithWbc('管理员更正验收患者')], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    await installSyntheticImagingAssets({
      assetDirectory: created.assetDirectory,
      assets: [
        { assetId: massCt, examCode: 'chest-ct-plain' },
        { assetId: massRadiograph, examCode: 'chest-radiograph' },
      ],
      catalogDirectory: created.catalogDirectory,
      matching: imagingMatching,
    })
    const labServiceId = seedOutpatientWbcLabService(created.runtime)
    const adminCookie = await signIn(created.runtime)
    const syntheticCaseId = await generateCase(created.runtime, adminCookie)
    await prepareImaging(created.runtime, adminCookie, [syntheticCaseId])
    const visit = await startConsultation(created.runtime, adminCookie, syntheticCaseId)
    const gate = await satisfyOutpatientOrderPrerequisites(created.runtime, visit.doctor, visit.outpatientCaseId)
    await dispatchAll(created.runtime)

    // Issue + pay + auto-report laboratory request
    expect((await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { catalogItemId: labServiceId, expectedDraftVersion: 0, indicationCode: 'clinical-assessment' },
      }, 'PUT'),
    )).status).toBe(200)
    const labIssued = issueLaboratoryRequestResponseSchema.parse(await (await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(created.runtime, {
      caseId: visit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: labIssued.billing!.chargeItemId,
    })

    // Issue + pay + auto-report imaging request
    expect((await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 0, indication: '评估肺部结节', serviceId: 'imaging-chest-radiograph' },
      }, 'PUT'),
    )).status).toBe(200)
    const imgIssued = issueImagingRequestResponseSchema.parse(await (await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(created.runtime, {
      caseId: visit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: imgIssued.billing!.chargeItemId,
    })
    await dispatchAll(created.runtime)

    const detail = await doctorCaseDetail(created.runtime, visit.doctor, visit.outpatientCaseId)
    const labReq = detail.laboratoryRequests!.requests.find(item => item.id === labIssued.id)!
    const imgReq = detail.imagingRequests!.requests.find(item => item.id === imgIssued.id)!

    // Read original FHIR DiagnosticReports before correction
    const origLabDr = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${labReq.report!.diagnosticReportId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const origImgDr = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${imgReq.report!.diagnosticReportId}`,
      { headers: { cookie: visit.doctor } },
    )).json())

    // Administrator corrects laboratory report
    const labCorrectInit = mutation(adminCookie, {
      expectedVersions: {
        [`DiagnosticReport/${labReq.report!.diagnosticReportId}`]: labReq.report!.diagnosticReportVersion,
      },
      input: {
        conclusion: '管理员复核后白细胞计数在参考范围内。',
        expectedRequestVersion: labReq.version,
        reason: '核对仪器原始值更正',
        results: labReq.report!.results.map(result => ({
          code: result.code,
          value: result.code === '6690-2' ? 7.2 : result.value,
        })),
      },
    })
    const labCorrectKey = labCorrectInit.headers['idempotency-key']
    const labCorrectRes = await created.runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReq.report!.diagnosticReportId}/actions/correct`,
      labCorrectInit,
    )
    expect(labCorrectRes.status).toBe(200)
    const labCorrection = correctLaboratoryReportResponseSchema.parse(await labCorrectRes.json())

    // Corrected laboratory DiagnosticReport keeps category, code, performer, subject, encounter, basedOn, and specimen unchanged
    const correctedLabDr = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${labCorrection.data.diagnosticReportId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(correctedLabDr.category).toEqual(origLabDr.category)
    expect(correctedLabDr.performer).toEqual(origLabDr.performer)
    expect(correctedLabDr).toMatchObject({
      basedOn: origLabDr.basedOn,
      code: origLabDr.code,
      encounter: origLabDr.encounter,
      specimen: origLabDr.specimen,
      status: 'corrected',
      subject: origLabDr.subject,
    })

    // Service-level report correction rejects system role directly (accepts administrator only)
    expect(() => created.runtime.workflow.correctLaboratoryReport({
      conclusion: '系统角色越权更正尝试',
      context: {
        actorId: 'actor-lis-system',
        actorKind: 'system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'lis-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      diagnosticReportId: labCorrection.data.diagnosticReportId,
      expectedRequestVersion: labCorrection.data.requestVersion,
      expectedVersions: { [`DiagnosticReport/${labCorrection.data.diagnosticReportId}`]: '1' },
      idempotencyKey: `sys-role-correct-denied-${randomUUID()}`,
      reason: '越权测试',
      requestId: labReq.id,
      results: [{ code: '6690-2', value: 7.0 }],
    })).toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_OPERATION_NOT_ALLOWED', 403)))

    // Provenance, AuditQuery, AuditEvent, and command receipt all attribute correction to administrator
    const labAuditEvent = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/AuditEvent/${labCorrection.auditId}`,
      { headers: { cookie: adminCookie } },
    )).json())
    expect(labAuditEvent).toMatchObject({
      agent: [
        {
          requestor: true,
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'actor-administrator',
            },
          },
        },
        {
          requestor: false,
          role: [{
            coding: [{
              code: 'practitioner-role-administrator',
              display: 'administrator',
              system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role',
            }],
            text: 'administrator',
          }],
          type: { text: 'Acting practitioner' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/practitioner',
              value: 'practitioner-administrator',
            },
          },
        },
      ],
    })
    const labProv = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/Provenance/${labCorrection.data.provenanceId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(labProv).toMatchObject({
      agent: [
        {
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'actor-administrator',
            },
          },
        },
        {
          role: [
            {
              coding: [{
                code: 'practitioner-role-administrator',
                display: 'administrator',
                system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role',
              }],
              text: 'administrator',
            },
            { text: 'Laboratory report corrector' },
          ],
          type: { text: 'Acting practitioner' },
          who: { reference: 'Practitioner/practitioner-administrator' },
        },
      ],
    })
    const labCorrectAudit = new AuditQuery(created.runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).find(entry => entry.auditId === labCorrection.auditId)
    expect(labCorrectAudit).toMatchObject({
      actorId: 'actor-administrator',
      operation: 'laboratory-report.correct',
      outcome: 'success',
      roleCode: 'administrator',
    })
    const labReceiptRes = await created.runtime.app.request(
      `/api/his/v1/command-receipts?operationId=laboratory-report.correct&idempotencyKey=${encodeURIComponent(labCorrectKey)}`,
      { headers: { cookie: adminCookie } },
    )
    expect(labReceiptRes.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await labReceiptRes.json())).toMatchObject({
      idempotencyKey: labCorrectKey,
      operationId: 'laboratory-report.correct',
      response: labCorrection,
      status: 'completed',
    })
    // Pre-W1-5 legacy receipt hashed with `lis-system` replays cleanly on identical admin retry,
    // while reusing the key with a different payload still fails with 409 IDEMPOTENCY_KEY_REUSED.
    const adminActorCtx = await created.runtime.identity.resolveAdministratorActor(
      new Headers({ cookie: adminCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' }),
      'POST',
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReq.report!.diagnosticReportId}/actions/correct`,
    )
    const legacyLabHash = commandRequestHash({
      context: { ...adminActorCtx, roleCode: 'lis-system' },
      expectedVersions: {
        [`DiagnosticReport/${labReq.report!.diagnosticReportId}`]: labReq.report!.diagnosticReportVersion,
      },
      input: {
        conclusion: '管理员复核后白细胞计数在参考范围内。',
        diagnosticReportId: labReq.report!.diagnosticReportId,
        expectedRequestVersion: labReq.version,
        reason: '核对仪器原始值更正',
        requestId: labReq.id,
        results: labReq.report!.results.map(result => ({
          code: result.code,
          value: result.code === '6690-2' ? 7.2 : result.value,
        })),
      },
      operation: 'laboratory-report.correct',
    })
    created.runtime.database.driver.prepare(`
      UPDATE command_receipt SET request_hash = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND actor_id = 'actor-administrator'
        AND operation = 'laboratory-report.correct' AND idempotency_key = ?
    `).run(legacyLabHash, labCorrectKey)
    const labLegacyReplayRes = await created.runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReq.report!.diagnosticReportId}/actions/correct`,
      labCorrectInit,
    )
    expect(labLegacyReplayRes.status).toBe(200)
    expect(correctLaboratoryReportResponseSchema.parse(await labLegacyReplayRes.json())).toEqual(labCorrection)
    const labLegacyConflictRes = await created.runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReq.report!.diagnosticReportId}/actions/correct`,
      {
        ...labCorrectInit,
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${labReq.report!.diagnosticReportId}`]: labReq.report!.diagnosticReportVersion,
          },
          input: {
            conclusion: '篡改后的检验结论',
            expectedRequestVersion: labReq.version,
            reason: '不同更正理由',
            results: labReq.report!.results.map(result => ({
              code: result.code,
              value: result.code === '6690-2' ? 7.2 : result.value,
            })),
          },
        }),
      },
    )
    expect(labLegacyConflictRes.status).toBe(409)

    // Publish a second reviewed report revision for the same imaging asset before administrator correction
    await installSyntheticImagingAssets({
      assetDirectory: created.assetDirectory,
      assets: [
        { assetId: massCt, examCode: 'chest-ct-plain' },
        { assetId: massRadiograph, examCode: 'chest-radiograph', reportRevisions: 2 },
      ],
      catalogDirectory: created.catalogDirectory,
      matching: imagingMatching,
    })

    // Administrator corrects imaging report
    const imgCorrectInit = mutation(adminCookie, {
      expectedVersions: {
        [`DiagnosticReport/${imgReq.report!.diagnosticReportId}`]: imgReq.report!.diagnosticReportVersion,
      },
      input: {
        expectedRequestVersion: imgReq.version,
        reason: '管理员更正影像报告措辞',
        reportRevision: 2,
      },
    })
    const imgCorrectKey = imgCorrectInit.headers['idempotency-key']
    const imgCorrectRes = await created.runtime.app.request(
      `/api/his/v1/imaging-requests/${imgReq.id}/reports/${imgReq.report!.diagnosticReportId}/actions/correct`,
      imgCorrectInit,
    )
    expect(imgCorrectRes.status).toBe(200)
    const imgCorrection = correctImagingReportResponseSchema.parse(await imgCorrectRes.json())

    const correctedImgDr = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${imgCorrection.data.diagnosticReportId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(correctedImgDr).toMatchObject({
      basedOn: origImgDr.basedOn,
      category: origImgDr.category,
      code: origImgDr.code,
      encounter: origImgDr.encounter,
      status: 'corrected',
      study: origImgDr.study,
      subject: origImgDr.subject,
    })
    const imgProv = fhirResourceSchema.parse(await (await created.runtime.app.request(
      `/fhir/R5/Provenance/${imgCorrection.data.provenanceId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(imgProv).toMatchObject({
      agent: [
        {
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'actor-administrator',
            },
          },
        },
        {
          role: [
            {
              coding: [{
                code: 'practitioner-role-administrator',
                display: 'administrator',
                system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role',
              }],
              text: 'administrator',
            },
            { text: 'Imaging report corrector' },
          ],
          who: { reference: 'Practitioner/practitioner-administrator' },
        },
      ],
    })
    expect(new AuditQuery(created.runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).find(entry => entry.auditId === imgCorrection.auditId)).toMatchObject({
      actorId: 'actor-administrator',
      operation: 'imaging-report.correct',
      outcome: 'success',
      roleCode: 'administrator',
    })
    const imgReceiptRes = await created.runtime.app.request(
      `/api/his/v1/command-receipts?operationId=imaging-report.correct&idempotencyKey=${encodeURIComponent(imgCorrectKey)}`,
      { headers: { cookie: adminCookie } },
    )
    expect(imgReceiptRes.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await imgReceiptRes.json())).toMatchObject({
      idempotencyKey: imgCorrectKey,
      operationId: 'imaging-report.correct',
      response: imgCorrection,
      status: 'completed',
    })
    // Pre-W1-5 legacy receipt hashed with `ris-system` replays cleanly on identical admin retry
    const legacyImgHash = commandRequestHash({
      context: { ...adminActorCtx, roleCode: 'ris-system' },
      expectedVersions: {
        [`DiagnosticReport/${imgReq.report!.diagnosticReportId}`]: imgReq.report!.diagnosticReportVersion,
      },
      input: {
        diagnosticReportId: imgReq.report!.diagnosticReportId,
        expectedRequestVersion: imgReq.version,
        reason: '管理员更正影像报告措辞',
        reportRevision: 2,
        requestId: imgReq.id,
      },
      operation: 'imaging-report.correct',
    })
    created.runtime.database.driver.prepare(`
      UPDATE command_receipt SET request_hash = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND actor_id = 'actor-administrator'
        AND operation = 'imaging-report.correct' AND idempotency_key = ?
    `).run(legacyImgHash, imgCorrectKey)
    const imgLegacyReplayRes = await created.runtime.app.request(
      `/api/his/v1/imaging-requests/${imgReq.id}/reports/${imgReq.report!.diagnosticReportId}/actions/correct`,
      imgCorrectInit,
    )
    expect(imgLegacyReplayRes.status).toBe(200)
    expect(correctImagingReportResponseSchema.parse(await imgLegacyReplayRes.json())).toEqual(imgCorrection)
    // Service-level imaging report correction rejects ris-system directly (accepts administrator only)
    await expect(created.runtime.diagnostics.correctImagingReport({
      context: {
        actorId: 'actor-ris-system',
        actorKind: 'system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'ris-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      diagnosticReportId: imgCorrection.data.diagnosticReportId,
      expectedRequestVersion: imgCorrection.data.requestVersion,
      expectedVersions: { [`DiagnosticReport/${imgCorrection.data.diagnosticReportId}`]: '1' },
      idempotencyKey: `sys-ris-correct-denied-${randomUUID()}`,
      reason: '系统角色越权影像更正测试',
      reportRevision: 1,
      requestId: imgReq.id,
    })).rejects.toSatisfy(expectIdentityError('SYSTEM_ACTOR_OPERATION_NOT_ALLOWED', 403))

    // 2. Pathology correction in its dedicated breast-case runtime
    const pathCreated = await createImagingRuntime([breastCaseBundle({ name: '病理管理员更正患者' })], { persona: true })
    temporaryDirectories.push(pathCreated.directory)
    runtimes.push(pathCreated.runtime)
    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: luminalSlide }],
    })
    const pathAdmin = await signIn(pathCreated.runtime)
    const pathCaseId = await generateCase(pathCreated.runtime, pathAdmin)
    await preparePathology(pathCreated.runtime, pathAdmin, [pathCaseId])
    const pathVisit = await startConsultation(pathCreated.runtime, pathAdmin, pathCaseId)
    const pathGate = await satisfyOutpatientOrderPrerequisites(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId)
    await dispatchAll(pathCreated.runtime)

    expect((await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/draft`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: {
          expectedDraftVersion: 0,
          purpose: '乳腺手术切片会诊复核',
          serviceId: 'pathology-breast-slide-consultation',
          sourceProcedureReference: 'urn:uuid:procedure-0',
        },
      }, 'PUT'),
    )).status).toBe(200)
    const pathIssued = issuePathologyRequestResponseSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/actions/issue`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(pathCreated.runtime, {
      caseId: pathVisit.outpatientCaseId,
      category: 'pathology',
      chargeItemId: pathIssued.billing!.chargeItemId,
    })
    await dispatchAll(pathCreated.runtime)

    const pathReq = (await doctorCaseDetail(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId))
      .pathologyRequests!.requests[0]!
    const origPathDr = fhirResourceSchema.parse(await (await pathCreated.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${pathReq.report!.diagnosticReportId}`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())

    // Publish a second reviewed report revision for the same pathology slide before administrator correction
    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: luminalSlide, reportRevisions: 2 }],
    })

    const pathCorrectInit = mutation(pathAdmin, {
      expectedVersions: {
        [`DiagnosticReport/${pathReq.report!.diagnosticReportId}`]: pathReq.report!.diagnosticReportVersion,
      },
      input: {
        expectedRequestVersion: pathReq.version,
        reason: '管理员更正病理镜下所见措辞',
        reportRevision: 2,
      },
    })
    const pathCorrectKey = pathCorrectInit.headers['idempotency-key']
    const pathCorrectRes = await pathCreated.runtime.app.request(
      `/api/his/v1/pathology-requests/${pathReq.id}/reports/${pathReq.report!.diagnosticReportId}/actions/correct`,
      pathCorrectInit,
    )
    expect(pathCorrectRes.status).toBe(200)
    const pathCorrection = correctPathologyReportResponseSchema.parse(await pathCorrectRes.json())

    const correctedPathDr = fhirResourceSchema.parse(await (await pathCreated.runtime.app.request(
      `/fhir/R5/DiagnosticReport/${pathCorrection.data.diagnosticReportId}`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())
    expect(correctedPathDr).toMatchObject({
      basedOn: origPathDr.basedOn,
      category: origPathDr.category,
      code: origPathDr.code,
      encounter: origPathDr.encounter,
      specimen: origPathDr.specimen,
      status: 'corrected',
      study: origPathDr.study,
      subject: origPathDr.subject,
    })
    const pathProv = fhirResourceSchema.parse(await (await pathCreated.runtime.app.request(
      `/fhir/R5/Provenance/${pathCorrection.data.provenanceId}`,
      { headers: { cookie: pathVisit.doctor } },
    )).json())
    expect(pathProv).toMatchObject({
      agent: [
        {
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'actor-administrator',
            },
          },
        },
        {
          role: [
            {
              coding: [{
                code: 'practitioner-role-administrator',
                display: 'administrator',
                system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role',
              }],
              text: 'administrator',
            },
            { text: 'Pathology report corrector' },
          ],
          who: { reference: 'Practitioner/practitioner-administrator' },
        },
      ],
    })
    expect(new AuditQuery(pathCreated.runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).find(entry => entry.auditId === pathCorrection.auditId)).toMatchObject({
      actorId: 'actor-administrator',
      operation: 'pathology-report.correct',
      outcome: 'success',
      roleCode: 'administrator',
    })
    const pathReceiptRes = await pathCreated.runtime.app.request(
      `/api/his/v1/command-receipts?operationId=pathology-report.correct&idempotencyKey=${encodeURIComponent(pathCorrectKey)}`,
      { headers: { cookie: pathAdmin } },
    )
    expect(pathReceiptRes.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await pathReceiptRes.json())).toMatchObject({
      idempotencyKey: pathCorrectKey,
      operationId: 'pathology-report.correct',
      response: pathCorrection,
      status: 'completed',
    })
    // Pre-W1-5 legacy receipt hashed with `pathology-system` replays cleanly on identical admin retry
    const pathAdminActorCtx = await pathCreated.runtime.identity.resolveAdministratorActor(
      new Headers({ cookie: pathAdmin, 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' }),
      'POST',
      `/api/his/v1/pathology-requests/${pathReq.id}/reports/${pathReq.report!.diagnosticReportId}/actions/correct`,
    )
    const legacyPathHash = commandRequestHash({
      context: { ...pathAdminActorCtx, roleCode: 'pathology-system' },
      expectedVersions: {
        [`DiagnosticReport/${pathReq.report!.diagnosticReportId}`]: pathReq.report!.diagnosticReportVersion,
      },
      input: {
        diagnosticReportId: pathReq.report!.diagnosticReportId,
        expectedRequestVersion: pathReq.version,
        reason: '管理员更正病理镜下所见措辞',
        reportRevision: 2,
        requestId: pathReq.id,
      },
      operation: 'pathology-report.correct',
    })
    pathCreated.runtime.database.driver.prepare(`
      UPDATE command_receipt SET request_hash = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND actor_id = 'actor-administrator'
        AND operation = 'pathology-report.correct' AND idempotency_key = ?
    `).run(legacyPathHash, pathCorrectKey)
    const pathLegacyReplayRes = await pathCreated.runtime.app.request(
      `/api/his/v1/pathology-requests/${pathReq.id}/reports/${pathReq.report!.diagnosticReportId}/actions/correct`,
      pathCorrectInit,
    )
    expect(pathLegacyReplayRes.status).toBe(200)
    expect(correctPathologyReportResponseSchema.parse(await pathLegacyReplayRes.json())).toEqual(pathCorrection)
    // Service-level pathology report correction rejects pathology-system directly (accepts administrator only)
    await expect(pathCreated.runtime.diagnostics.correctPathologyReport({
      context: {
        actorId: 'actor-pathology-system',
        actorKind: 'system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'pathology-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      diagnosticReportId: pathCorrection.data.diagnosticReportId,
      expectedRequestVersion: pathCorrection.data.requestVersion,
      expectedVersions: { [`DiagnosticReport/${pathCorrection.data.diagnosticReportId}`]: '1' },
      idempotencyKey: `sys-path-correct-denied-${randomUUID()}`,
      reason: '系统角色越权病理更正测试',
      reportRevision: 1,
      requestId: pathReq.id,
    })).rejects.toSatisfy(expectIdentityError('SYSTEM_ACTOR_OPERATION_NOT_ALLOWED', 403))

    // Runtime CommandExecutor enforces system principal allowlist fail-closed even when a valid resolved
    // actor-lis-system ActorContext is passed directly to an un-allowlisted command operation.
    const resolvedLisActor = created.runtime.identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      operation: 'laboratory-request.report',
      resource: 'laboratory-request',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })
    let executedHandlers = 0
    for (const forbiddenOp of ['outpatient.order.cancel', 'imaging-request.report'] as const) {
      expect(() => created.runtime.commands.execute({
        context: resolvedLisActor,
        dataSchema: z.object({ ok: z.literal(true) }),
        expectedVersions: {},
        idempotencyKey: `runtime-sys-op-denied-${forbiddenOp}-${randomUUID()}`,
        input: {},
        operation: forbiddenOp,
      }, () => {
        executedHandlers += 1
        return { data: { ok: true as const }, effects: [] }
      })).toThrow(expect.toSatisfy(expectIdentityError('SYSTEM_ACTOR_OPERATION_NOT_ALLOWED', 403)))
    }
    expect(executedHandlers).toBe(0)
  }, 30_000)

  it('fails closed on mid-flight system principal disable in async report handlers, preserves ambiguous outbox status, and composes WorkspaceRepository.install with options.now', async () => {
    // 1. Fresh runtime honors options.now for workspace.created_at & provisioned diagnostic system actors,
    //    and WorkspaceRepository.install composes cleanly inside an outer transaction.
    const fixedNow = '2026-12-08T01:23:45.000Z'
    const fixedDir = await mkdtemp(join(tmpdir(), 'clinmesh-sys-fixed-now-'))
    temporaryDirectories.push(fixedDir)
    const fixedRuntime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(fixedDir, 'clinmesh.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      now: () => new Date(fixedNow),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(fixedRuntime)
    const demoWorkspace = new WorkspaceRepository(fixedRuntime.database).getWorkspaceState('workspace-demo')
    expect(demoWorkspace?.createdAt).toBe(fixedNow)
    const demoActorCreatedAts = z.array(z.object({ created_at: z.string() })).parse(fixedRuntime.database.driver.prepare(`
      SELECT created_at FROM workspace_actor
      WHERE workspace_id = 'workspace-demo' AND kind = 'system'
      ORDER BY actor_id
    `).all())
    expect(demoActorCreatedAts).toEqual(Array.from({ length: 10 }, () => ({ created_at: fixedNow })))

    // Outer atomic transaction wrapping install + provisionWorkspaceDiagnosticSystemActors
    const atomicCreatedAt = '2026-12-08T02:34:56.000Z'
    const workspaces = new WorkspaceRepository(fixedRuntime.database)
    fixedRuntime.database.driver.transaction(() => {
      workspaces.install({
        createdAt: atomicCreatedAt,
        epoch: 'epoch-1',
        scenarioId: 'live-bootstrap-v1',
        scenarioRunId: 'run-live-1',
        workspaceId: 'workspace-atomic-tx',
        workspaceName: '原子事务测试工作区',
      })
      provisionWorkspaceDiagnosticSystemActors(
        fixedRuntime.database,
        { workspaceId: 'workspace-atomic-tx' },
        { workspaces },
      )
    }).immediate()
    expect(z.array(z.object({ actor_id: z.string(), created_at: z.string() })).parse(fixedRuntime.database.driver.prepare(`
      SELECT actor_id, created_at FROM workspace_actor
      WHERE workspace_id = 'workspace-atomic-tx' AND kind = 'system'
      ORDER BY actor_id
    `).all())).toEqual([
      { actor_id: 'actor-lis-system', created_at: atomicCreatedAt },
      { actor_id: 'actor-pathology-system', created_at: atomicCreatedAt },
      { actor_id: 'actor-previsit-intake-system', created_at: atomicCreatedAt },
      { actor_id: 'actor-ris-system', created_at: atomicCreatedAt },
      { actor_id: 'actor-system-background', created_at: atomicCreatedAt },
      { actor_id: 'system:followup', created_at: atomicCreatedAt },
      { actor_id: 'system:patient-channel', created_at: atomicCreatedAt },
      { actor_id: 'system:simulation-cashier', created_at: atomicCreatedAt },
      { actor_id: 'system:simulation-registrar', created_at: atomicCreatedAt },
      { actor_id: 'system:simulation-triage', created_at: atomicCreatedAt },
    ])

    // 2. Mid-flight disable TOCTOU check for laboratory.report-request + ambiguous outcome preservation
    const created = await createImagingRuntime([caseBundleWithWbc('在途停用检验影像患者')], { persona: true })
    temporaryDirectories.push(created.directory)
    runtimes.push(created.runtime)
    await installSyntheticImagingAssets({
      assetDirectory: created.assetDirectory,
      assets: [
        { assetId: massCt, examCode: 'chest-ct-plain' },
        { assetId: massRadiograph, examCode: 'chest-radiograph' },
      ],
      catalogDirectory: created.catalogDirectory,
      matching: imagingMatching,
    })
    const adminCookie = await signIn(created.runtime)
    const caseId = await generateCase(created.runtime, adminCookie)
    await prepareImaging(created.runtime, adminCookie, [caseId])
    const visit = await startConsultation(created.runtime, adminCookie, caseId)
    const gate = await satisfyOutpatientOrderPrerequisites(created.runtime, visit.doctor, visit.outpatientCaseId)
    await dispatchAll(created.runtime)

    // Issue and pay laboratory request, then advance to laboratory.report-request
    const labServiceId = seedOutpatientWbcLabService(created.runtime)
    const labDraftRes = await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { catalogItemId: labServiceId, expectedDraftVersion: 0, indicationCode: 'clinical-assessment' },
      }, 'PUT'),
    )
    expect(labDraftRes.status).toBe(200)
    const labDraft = laboratoryRequestDraftResponseSchema.parse(await labDraftRes.json()).data
    const labIssued = issueLaboratoryRequestResponseSchema.parse(await (await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: labDraft.draftVersion },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(created.runtime, {
      caseId: visit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: labIssued.billing!.chargeItemId,
    })
    await created.runtime.dispatcher.dispatchOnce({ kinds: ['laboratory.accept-request'] })
    await created.runtime.dispatcher.dispatchOnce({ kinds: ['laboratory.start-request'] })

    // 2a. Disable actor-lis-system mid-flight during resolveLaboratoryRequest -> must NOT commit report or mark failed
    const origResolveLab = created.runtime.caseSimulation.resolveLaboratoryRequest.bind(created.runtime.caseSimulation)
    const labSpy = vi.spyOn(created.runtime.caseSimulation, 'resolveLaboratoryRequest')
      .mockImplementationOnce(async (...args) => {
        const result = await origResolveLab(...args)
        created.runtime.database.driver.prepare(`
          UPDATE workspace_actor SET status = 'disabled'
          WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
        `).run()
        return result
      })
    const toctouLabEvent = await created.runtime.dispatcher.dispatchOnce({ kinds: ['laboratory.report-request'] })
    expect(toctouLabEvent?.status).toBe('failed')
    expect(z.object({ next_attempt_at: z.string() }).parse(created.runtime.database.driver.prepare(
      'SELECT next_attempt_at FROM outbox_event WHERE event_id = ?',
    ).get(toctouLabEvent!.eventId)).next_attempt_at).not.toBe('9999-12-31T23:59:59.999Z')
    expect((await doctorCaseDetail(created.runtime, visit.doctor, visit.outpatientCaseId))
      .laboratoryRequests!.requests[0]!.status).toBe('in-progress')

    // 2b. Re-enable actor-lis-system, then during the next attempt disable it AND throw ModelTaskOutcomeUnknownError
    //     -> handler must catch IdentityError on failLaboratoryResultGeneration and return { status: 'ambiguous' } cleanly!
    created.runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
    `).run()
    created.runtime.database.driver.prepare(`
      UPDATE outbox_event SET next_attempt_at = '2000-01-01T00:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND kind = 'laboratory.report-request'
    `).run()
    labSpy.mockImplementationOnce(async () => {
      created.runtime.database.driver.prepare(`
        UPDATE workspace_actor SET status = 'disabled'
        WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-lis-system'
      `).run()
      throw new ModelTaskOutcomeUnknownError('simulated ambiguous outcome')
    })
    const ambiguousLabEvent = await created.runtime.dispatcher.dispatchOnce({ kinds: ['laboratory.report-request'] })
    expect(ambiguousLabEvent?.status).toBe('ambiguous')
    labSpy.mockRestore()

    // 3. Mid-flight disable TOCTOU check for imaging.report-request
    expect((await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/draft`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 0, indication: '影像 TOCTOU 测试', serviceId: 'imaging-chest-radiograph' },
      }, 'PUT'),
    )).status).toBe(200)
    const imgIssued = issueImagingRequestResponseSchema.parse(await (await created.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/actions/issue`,
      mutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(created.runtime, {
      caseId: visit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: imgIssued.billing!.chargeItemId,
    })
    await created.runtime.dispatcher.dispatchOnce({ kinds: ['imaging.accept-request'] })
    await created.runtime.dispatcher.dispatchOnce({ kinds: ['imaging.start-request'] })

    const origResolveImg = created.runtime.caseSimulation.resolveImagingRequest.bind(created.runtime.caseSimulation)
    const imgSpy = vi.spyOn(created.runtime.caseSimulation, 'resolveImagingRequest')
      .mockImplementationOnce(async (...args) => {
        const result = await origResolveImg(...args)
        created.runtime.database.driver.prepare(`
          UPDATE workspace_actor SET status = 'disabled'
          WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-ris-system'
        `).run()
        return result
      })
    const toctouImgEvent = await created.runtime.dispatcher.dispatchOnce({ kinds: ['imaging.report-request'] })
    expect(toctouImgEvent?.status).toBe('failed')
    expect(z.object({ next_attempt_at: z.string() }).parse(created.runtime.database.driver.prepare(
      'SELECT next_attempt_at FROM outbox_event WHERE event_id = ?',
    ).get(toctouImgEvent!.eventId)).next_attempt_at).not.toBe('9999-12-31T23:59:59.999Z')
    expect((await doctorCaseDetail(created.runtime, visit.doctor, visit.outpatientCaseId))
      .imagingRequests!.requests[0]!.status).toBe('in-progress')
    imgSpy.mockRestore()

    // 4. Mid-flight disable TOCTOU check for pathology.report-request
    const pathCreated = await createImagingRuntime([breastCaseBundle({ name: '在途停用病理患者' })], { persona: true })
    temporaryDirectories.push(pathCreated.directory)
    runtimes.push(pathCreated.runtime)
    await installSyntheticPathologySlides({
      assetDirectory: pathCreated.pathologyAssetDirectory,
      catalogDirectory: pathCreated.pathologyCatalogDirectory,
      slides: [{ assetId: luminalSlide }],
    })
    const pathAdmin = await signIn(pathCreated.runtime)
    const pathCaseId = await generateCase(pathCreated.runtime, pathAdmin)
    await preparePathology(pathCreated.runtime, pathAdmin, [pathCaseId])
    const pathVisit = await startConsultation(pathCreated.runtime, pathAdmin, pathCaseId)
    const pathGate = await satisfyOutpatientOrderPrerequisites(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId)
    await dispatchAll(pathCreated.runtime)

    expect((await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/draft`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: {
          expectedDraftVersion: 0,
          purpose: '病理 TOCTOU 测试',
          serviceId: 'pathology-breast-slide-consultation',
          sourceProcedureReference: 'urn:uuid:procedure-0',
        },
      }, 'PUT'),
    )).status).toBe(200)
    const pathIssued = issuePathologyRequestResponseSchema.parse(await (await pathCreated.runtime.app.request(
      `/api/his/v1/encounters/${pathVisit.encounterId}/pathology-request/actions/issue`,
      mutation(pathVisit.doctor, {
        expectedVersions: { [`Encounter/${pathVisit.encounterId}`]: pathGate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )).json()).data.request
    await payOutpatientInvestigation(pathCreated.runtime, {
      caseId: pathVisit.outpatientCaseId,
      category: 'pathology',
      chargeItemId: pathIssued.billing!.chargeItemId,
    })
    await pathCreated.runtime.dispatcher.dispatchOnce({ kinds: ['pathology.accept-request'] })
    await pathCreated.runtime.dispatcher.dispatchOnce({ kinds: ['pathology.start-request'] })

    const origResolvePath = pathCreated.runtime.caseSimulation.resolvePathologyRequest.bind(pathCreated.runtime.caseSimulation)
    const pathSpy = vi.spyOn(pathCreated.runtime.caseSimulation, 'resolvePathologyRequest')
      .mockImplementationOnce(async (...args) => {
        const result = await origResolvePath(...args)
        pathCreated.runtime.database.driver.prepare(`
          UPDATE workspace_actor SET status = 'disabled'
          WHERE workspace_id = 'workspace-demo' AND actor_id = 'actor-pathology-system'
        `).run()
        return result
      })
    const toctouPathEvent = await pathCreated.runtime.dispatcher.dispatchOnce({ kinds: ['pathology.report-request'] })
    expect(toctouPathEvent?.status).toBe('failed')
    expect(z.object({ next_attempt_at: z.string() }).parse(pathCreated.runtime.database.driver.prepare(
      'SELECT next_attempt_at FROM outbox_event WHERE event_id = ?',
    ).get(toctouPathEvent!.eventId)).next_attempt_at).not.toBe('9999-12-31T23:59:59.999Z')
    expect((await doctorCaseDetail(pathCreated.runtime, pathVisit.doctor, pathVisit.outpatientCaseId))
      .pathologyRequests!.requests[0]!.status).toBe('in-progress')
    pathSpy.mockRestore()
  }, 30_000)
})
