import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listCareTeamAssignmentsResponseSchema } from '@clinmesh/contracts/care-team'
import {
  CHANGESET_PREVIEW_DEGRADED_MESSAGE,
  CHANGESET_SAGA_DEFINITION_VERSION,
  adoptClinicalChangesetResponseSchema,
  dismissClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { ingestExternalReportResponseSchema } from '@clinmesh/contracts/external-reports'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  clinicalDocumentRevisionResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditQuery, DEFAULT_ENABLED_MODULE_IDS, RuntimeAssemblyStore, createDefaultRuntimeAssemblyProfile } from '../src/kernel/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  SequenceSyntheaProvider,
  acuteBronchitis,
  caseBundle,
  generateCase,
  lungCancer,
  prepareImaging,
  signIn as signInAdmin,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createCompletionReadyConsultation,
  signIn,
  startSyntheticPatientConsultation,
  structuredClinicalDocument,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import {
  breastCaseBundle,
  lumpectomy,
  preparePathology,
  receptorPositive,
} from './fixtures/pathology-scenario.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'ClinMesh-W3-6a-Synthetic-Password-Aa1!'

async function createChangesetEnabledRuntime(
  cleanups: Array<() => Promise<void>>,
  extraOptions: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
): Promise<TestRuntime> {
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'test-w3-6a-auth-secret-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-consultation-model',
    cursorSecret: 'test-w3-6a-cursor-secret-with-at-least-32-chars',
    databasePath: ':memory:',
    demoPassword: TEST_PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    investigationModel: 'fake-investigation-model',
    migrationMode: 'apply',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
    ...extraOptions,
  })
  cleanups.push(async () => { await runtime.close() })
  return runtime
}

async function fetchSessionContext(runtime: TestRuntime, cookie: string) {
  const res = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(res.status).toBe(200)
  return sessionContextSchema.parse(await res.json())
}

async function issueDoctorAssistGrant(
  runtime: TestRuntime,
  adminCookie: string,
  practitionerRoleId: string,
  operationIds: readonly string[],
): Promise<{ readonly token: string; readonly agentActorId: string; readonly grantId: string }> {
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: ORIGIN,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `w3-6a-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: [...operationIds],
      practitionerRoleId,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return {
    token: grant.token,
    agentActorId: client.actorId,
    grantId: grant.grantId,
  }
}

async function createActivatedOutpatientDoctor(input: {
  readonly runtime: TestRuntime
  readonly adminCookie: string
  readonly departmentId: string
  readonly displayName: string
  readonly email: string
}) {
  const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  if (!input.runtime.fhir.exists(repoCtx, 'Organization', input.departmentId)) {
    input.runtime.fhir.create(repoCtx, {
      resourceType: 'Organization',
      id: input.departmentId,
      active: true,
      name: '全科门诊测试科室',
      partOf: { reference: 'Organization/organization-clinmesh' },
    })
  }
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(input.adminCookie),
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: input.departmentId }],
      },
    }),
  })
  expect(createRes.status).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data

  const activateRes = await input.runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({
      activationCode: created.activationCode,
      password: TEST_PASSWORD,
    }),
  })
  expect(activateRes.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const cookie = await signIn(input.runtime, input.email, TEST_PASSWORD)
  return {
    actorId: created.actorId,
    cookie,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
  }
}

function fullClinicalNoteEditOperations(overrides?: Partial<Record<string, string>>) {
  const fields: Record<string, string> = {
    chiefComplaint: structuredClinicalDocument.chiefComplaint,
    presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '既往体健。',
    allergyHistory: '否认药物过敏史。',
    familyHistory: '否认家族遗传病史。',
    physicalExamination: structuredClinicalDocument.physicalExamination,
    assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition,
    followUp: structuredClinicalDocument.followUp,
    ...overrides,
  }
  return Object.entries(fields).map(([field, value]) => ({
    kind: 'set' as const,
    fieldPath: `clinicalNote.${field}`,
    value,
  }))
}

function tableRowCount(runtime: TestRuntime, tableName: string): number {
  const row = runtime.database.driver
    .prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`)
    .get() as { readonly cnt: number }
  return row.cnt
}

function snapshotDatabaseCounts(runtime: TestRuntime): Record<string, number> {
  const tables = [
    'command_receipt',
    'audit_log',
    'action_trace',
    'outbox_event',
    'fhir_resource',
    'clinical_document_draft',
    'clinical_document_sign_preview',
    'signed_clinical_document',
    'diagnosis_state',
    'diagnosis_confirmation',
    'laboratory_request',
    'laboratory_request_state',
    'examination_request_state',
    'examination_request_detail',
    'imaging_request_state',
    'imaging_request_detail',
    'pathology_request_state',
    'pathology_request_detail',
    'prescription',
    'prescription_draft_state',
    'no_medication_conclusion',
    'charge_record',
  ]
  return Object.fromEntries(tables.map(table => [table, tableRowCount(runtime, table)]))
}

function previewHeaders(cookie: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    origin: ORIGIN,
  }
}

describe('Preview W3-6a: clinical-changeset.sign.preview & clinical-changeset.sign runtime HTTP and fault injection', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function prepareNoteDrafts(fields: Record<string, string>, empty: string[] = []) {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctor = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(runtime, adminCookie, doctor.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'])
    const subject = { subjectKind: 'outpatient', subjectId: started.caseId }
    async function action(name: string, input: Record<string, unknown>, status = 200) {
      const response = await runtime.app.request(`/api/his/v1/clinical-changesets/actions/${name}`, {
        method: 'POST',
        headers: name === 'propose' ? {
          authorization: `Bearer ${grant.token}`, 'content-type': 'application/json',
          'idempotency-key': randomUUID(), origin: ORIGIN,
        } : name === 'preview-sign' ? previewHeaders(doctorCookie) : commandHeaders(doctorCookie),
        body: JSON.stringify({ input: { ...subject, ...input } }),
      })
      const body: unknown = await response.json()
      expect(response.status, JSON.stringify(body)).toBe(status)
      return body
    }
    const operations = fullClinicalNoteEditOperations({ presentIllness: '数分钟' })
      .filter(op => !empty.includes(op.fieldPath))
    const edited = editClinicalChangesetResponseSchema.parse(await action('edit', {
      expectedRev: 0, edits: [{ groupKind: 'clinical-note', action: 'patch', operations }],
    })).data.changeset
    const groupId = edited.groups.find(group => group.groupKind === 'clinical-note')!.groupId
    const entries = Object.entries(fields).map(([draftId, value]) => ({
      draftId, fieldPath: `clinicalNote.${draftId}`, value,
      sourceReferences: [{ reference: `Encounter/${started.encounterId}`, versionId: started.encounterVersion }],
    }))
    const proposed = proposeClinicalChangesetResponseSchema.parse(await action('propose', {
      expectedRev: edited.rev, turnId: 'note-turn', proposals: [{ groupId, groupKind: 'clinical-note', entries }],
    })).data.changeset
    return { action, groupId, proposed, runtime, doctorCookie, started }
  }

  it('DR-05 全部确认仅合并补句，手写冲突保留原文并阻止签署', async () => {
    const { action, groupId, proposed } = await prepareNoteDrafts({
      presentIllness: '约 3–4 分钟', pastHistory: '既往体健。无手术史。',
    })
    const adopted = adoptClinicalChangesetResponseSchema.parse(await action('adopt', {
      expectedRev: proposed.rev, scope: 'section', groupId, draftIds: ['presentIllness', 'pastHistory'],
    })).data.changeset
    const note = adopted.groups.find(group => group.groupId === groupId)
    expect(note?.payload).toMatchObject({ presentIllness: '数分钟', pastHistory: '既往体健。无手术史。' })
    expect(note?.agentDrafts.map(entry => entry.draftId)).toEqual(['presentIllness'])
    const selection = { expectedRev: adopted.rev, selectedGroupIds: [groupId] }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await action('preview-sign', selection))
    expect(preview.canSign).toBe(false)
    expect(preview.groups.find(group => group.groupId === groupId)?.issues).toContainEqual(expect.objectContaining({
      code: 'CLINICAL_NOTE_DRAFT_CONFLICT', fieldPath: 'clinicalNote.presentIllness', overridable: false,
    }))
    await action('sign', { ...selection, previewDigest: preview.payloadDigest }, 409)
    const replaced = adoptClinicalChangesetResponseSchema.parse(await action('adopt', {
      expectedRev: adopted.rev, scope: 'entry', groupId, draftId: 'presentIllness',
    })).data.changeset
    expect(replaced.groups.find(group => group.groupId === groupId)?.payload.presentIllness).toBe('约 3–4 分钟')
  })

  it('DR-06 DR-07 逐块采纳和直接修改保留出处，未确认项只留审计，修订不改前版来源', async () => {
    const { action, groupId, proposed, runtime, doctorCookie, started } = await prepareNoteDrafts({
      assessment: '待进一步评估', disposition: '门诊观察', auxiliaryExamination: '待补充资料',
    }, ['clinicalNote.assessment', 'clinicalNote.disposition'])
    const incomplete = previewClinicalChangesetSignResponseSchema.parse(await action('preview-sign', {
      expectedRev: proposed.rev, selectedGroupIds: [groupId],
    }))
    expect(incomplete.canSign).toBe(false)
    expect(incomplete.groups.flatMap(group => group.issues.map(issue => issue.message))).toContain('请核对并补全评估')
    const sourceReferences = [{ reference: `Encounter/${started.encounterId}`, versionId: started.encounterVersion }]
    const adopted = adoptClinicalChangesetResponseSchema.parse(await action('adopt', {
      expectedRev: proposed.rev, scope: 'entry', groupId, draftId: 'assessment',
    })).data.changeset
    const edited = editClinicalChangesetResponseSchema.parse(await action('edit', {
      expectedRev: adopted.rev,
      edits: [{ groupKind: 'clinical-note', groupId, action: 'patch', operations: [{
        kind: 'set', fieldPath: 'clinicalNote.disposition', value: '留观后复评', adoptedFromDraftId: 'disposition',
      }] }],
    })).data.changeset
    async function signNote(expectedRev: number, id: string) {
      const selection = { expectedRev, selectedGroupIds: [id] }
      const preview = previewClinicalChangesetSignResponseSchema.parse(await action('preview-sign', selection))
      expect(preview.canSign).toBe(true)
      const signed = signClinicalChangesetResponseSchema.parse(await action('sign', {
        ...selection, previewDigest: preview.payloadDigest,
      })).data
      expect(signed.outcome).toBe('committed')
      return signed.changeset
    }
    async function documents() {
      const response = await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
      expect(response.status).toBe(200)
      return doctorCaseDetailSchema.parse(await response.json()).clinicalDocument!.signed
    }
    const signed = await signNote(edited.rev, groupId)
    const first = (await documents()).find(doc => doc.revisionNumber === 1)!
    expect(first.content.auxiliaryExamination).toBeUndefined()
    expect(first.content.disposition).toBe('留观后复评')
    expect(first.originSnapshot).toMatchObject({
      groupId,
      fieldOrigins: {
        'clinicalNote.assessment': { adoptionMode: 'ai-adopted', sourceReferences },
        'clinicalNote.disposition': { adoptionMode: 'ai-edited', sourceReferences },
        'clinicalNote.presentIllness': { adoptionMode: 'manual' },
      },
      omittedDrafts: [{ fieldPath: 'clinicalNote.auxiliaryExamination', draftId: 'auxiliaryExamination', turnId: 'note-turn' }],
    })
    const successor = signed.groups.find(group => group.status === 'draft' && group.groupKind === 'clinical-note')!
    const revised = adoptClinicalChangesetResponseSchema.parse(await action('adopt', {
      expectedRev: signed.rev, scope: 'entry', groupId: successor.groupId, draftId: 'auxiliaryExamination',
    })).data.changeset
    const replacement = proposeClinicalChangesetResponseSchema.parse(await action('propose', {
      expectedRev: revised.rev, turnId: 'revise-turn',
      proposals: [{ groupId: successor.groupId, groupKind: 'clinical-note', entries: [{
        draftId: 'revise-history', fieldPath: 'clinicalNote.presentIllness', value: '持续半小时', sourceReferences,
      }] }],
    })).data.changeset
    const bulk = adoptClinicalChangesetResponseSchema.parse(await action('adopt', {
      expectedRev: replacement.rev, scope: 'all',
    })).data
    expect(bulk.adoptedEntries).toEqual([])
    const blocked = previewClinicalChangesetSignResponseSchema.parse(await action('preview-sign', {
      expectedRev: bulk.changeset.rev, selectedGroupIds: [successor.groupId],
    }))
    expect(blocked.canSign).toBe(false)
    const retained = dismissClinicalChangesetResponseSchema.parse(await action('dismiss', {
      expectedRev: bulk.changeset.rev, mode: 'entries', groupId: successor.groupId, draftIds: ['revise-history'],
    })).data.changeset
    await signNote(retained.rev, successor.groupId)
    const versions = await documents()
    expect(versions.find(doc => doc.documentId === first.documentId)).toEqual(first)
    expect(versions.find(doc => doc.revisionNumber === 2)?.content.historyOfPresentIllness).toBe('数分钟')
    expect(versions.find(doc => doc.revisionNumber === 2)?.originSnapshot).toMatchObject({
      groupId: successor.groupId,
      fieldOrigins: {
        'clinicalNote.assessment': { adoptionMode: 'ai-adopted', sourceReferences },
        'clinicalNote.disposition': { adoptionMode: 'ai-edited', sourceReferences },
        'clinicalNote.auxiliaryExamination': { adoptionMode: 'ai-adopted', sourceReferences },
      },
      omittedDrafts: [],
    })
  })

  it('executes silent preview with zero DB/outbox residuals, persists lastPreview, serializes per-workspace previews, and degrades to static precheck over 80ms', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 1. 医生编辑病历、诊断、检验（血常规）与处方（奥司他韦）四组
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            {
              groupKind: 'clinical-note',
              action: 'patch',
              operations: fullClinicalNoteEditOperations(),
            },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'laboratory',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items',
                rowId: 'lab-1',
                value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
              }],
            },
            {
              groupKind: 'prescription-sheet',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-1',
                value: {
                  catalogItemId: 'medication-oseltamivir',
                  doseText: '75 mg',
                  frequencyCode: 'BID',
                  routeCode: 'PO',
                  quantity: 10,
                  courseDays: 5,
                },
              }],
            },
          ],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const edited = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = edited.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const dxId = edited.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId
    const labId = edited.groups.find(g => g.groupKind === 'investigation-batch')!.groupId
    const rxId = edited.groups.find(g => g.groupKind === 'prescription-sheet')!.groupId

    // 2. 智能体不得调用 sign.preview 或 sign（403 OPERATION_IDENTITY_NOT_ALLOWED / OPERATION_NOT_ALLOWED）
    const agentPreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: edited.rev,
          selectedGroupIds: [noteId],
        },
      }),
    })
    expect(agentPreviewRes.status).toBe(403)

    // 3. 门诊前置门禁：仅选检查或处方而病历与主诊断尚未签署且未一并选择时返回 409 CHANGESET_PREREQUISITE_UNSIGNED
    const prereqRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: edited.rev,
          selectedGroupIds: [labId, rxId],
        },
      }),
    })
    expect(prereqRes.status).toBe(409)
    expect(apiErrorSchema.parse(await prereqRes.json())).toMatchObject({
      error: { code: 'CHANGESET_PREREQUISITE_UNSIGNED' },
    })

    // 4. W4 主体类别在 preview-sign 与 sign 上返回 422 CHANGESET_GROUP_KIND_NOT_ENABLED
    for (const w4Subject of ['patient', 'care-plan', 'diagnostic-closure'] as const) {
      const w4Preview = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: w4Subject,
            subjectId: 'sub-w4-1',
            expectedRev: 1,
            selectedGroupIds: ['g-1'],
          },
        }),
      })
      expect(w4Preview.status).toBe(422)
      expect(apiErrorSchema.parse(await w4Preview.json())).toMatchObject({
        error: { code: 'CHANGESET_GROUP_KIND_NOT_ENABLED' },
      })

      const w4Sign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: w4Subject,
            subjectId: 'sub-w4-1',
            expectedRev: 1,
            selectedGroupIds: ['g-1'],
            previewDigest: 'a'.repeat(64),
          },
        }),
      })
      expect(w4Sign.status).toBe(422)
      expect(apiErrorSchema.parse(await w4Sign.json())).toMatchObject({
        error: { code: 'CHANGESET_GROUP_KIND_NOT_ENABLED' },
      })
    }

    // 5. 完整四组静默预演（故意乱序传入，验证按 step_no 排序 + 组间版本传导 + 数据库零残留）
    // 使用受控时钟隔离冷启动 JIT 抖动，确保非降级分支断言稳定（80ms 熔断分支在步骤 7 独立验证）
    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let deterministicMs = 1_000
    proposalService.setTestHooks?.({
      nowMs: () => deterministicMs,
      onPreviewGroupStart: () => {
        deterministicMs += 10
      },
    })
    const countsBefore = snapshotDatabaseCounts(runtime)
    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: edited.rev,
          selectedGroupIds: [rxId, labId, dxId, noteId],
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(previewRes.status).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    expect(preview.groups.flatMap(g => g.issues)).toEqual([])
    expect(preview.canSign).toBe(true)
    expect(preview.degraded).toBe(false)
    expect(preview.degradedMessage).toBeNull()
    expect(preview.rev).toBe(edited.rev)
    expect(preview.payloadDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.selectedGroupIds).toEqual([noteId, dxId, labId, rxId])
    expect(preview.groups.map(g => g.status)).toEqual(['ready', 'ready', 'ready', 'ready'])
    expect(preview.expectedVersions[`Encounter/${started.encounterId}`]).toBe(started.encounterVersion)

    // 零回执、零审计、零轨迹、零 Outbox、零业务记录残留
    expect(snapshotDatabaseCounts(runtime)).toEqual(countsBefore)

    // 最近一次预演结果持久化在 clinical_changeset 上，刷新读取仍可显示
    const readAfterPreview = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    expect(readAfterPreview.lastPreviewRev).toBe(edited.rev)
    expect(readAfterPreview.lastPreviewAt).toBe(preview.checkedAt)
    expect(readAfterPreview.lastPreview?.payloadDigest).toBe(preview.payloadDigest)

    // 6. 单工作区并发预演严格串行执行
    const traceEvents: string[] = []
    let releaseFirst!: () => void
    const firstEntered = new Promise<void>(resolve => {
      let callCount = 0
      proposalService.setTestHooks?.({
        onPreviewEnterWorkspaceLock: async () => {
          callCount += 1
          const idx = callCount
          traceEvents.push(`enter-${idx}`)
          if (idx === 1) {
            resolve()
            await new Promise<void>(r => { releaseFirst = r })
          }
          traceEvents.push(`leave-${idx}`)
        },
      })
    })
    const previewBody = JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: started.caseId,
        expectedRev: edited.rev,
        selectedGroupIds: [noteId],
      },
    })
    const p1 = runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: previewBody,
    })
    await firstEntered
    const p2 = runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: previewBody,
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(traceEvents).toEqual(['enter-1'])
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(traceEvents).toEqual(['enter-1', 'leave-1', 'enter-2', 'leave-2'])

    // 7. 单次预演超过 80ms 熔断退回静态预检并返回临床降级提示（零业务残留）
    let fakeClockMs = 1_000
    proposalService.setTestHooks?.({
      nowMs: () => (fakeClockMs += 95),
    })
    const countsBeforeDegraded = snapshotDatabaseCounts(runtime)
    const degradedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: edited.rev,
          selectedGroupIds: [noteId, dxId],
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(degradedRes.status).toBe(200)
    const degradedPreview = previewClinicalChangesetSignResponseSchema.parse(await degradedRes.json())
    expect(degradedPreview.degraded).toBe(true)
    expect(degradedPreview.degradedMessage).toBe(CHANGESET_PREVIEW_DEGRADED_MESSAGE)
    expect(degradedPreview.groups.every(g => g.status === 'degraded')).toBe(true)
    expect(snapshotDatabaseCounts(runtime)).toEqual(countsBeforeDegraded)
  })

  it('提案按字段拒绝错形和目录外编码，批量限定合格项并保留旧草稿', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    const subject = { subjectKind: 'outpatient', subjectId: started.caseId }
    const propose = (investigationKind: string, rows: object[]) => runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(), origin: ORIGIN },
      body: JSON.stringify({ input: { ...subject, expectedRev: 0, turnId: randomUUID(),
        proposals: [{ groupKind: 'investigation-batch', investigationKind, entries: rows.map((item, i) => ({
          draftId: 'lab-' + i, rowId: 'row-' + i, operation: 'list-add', fieldPath: 'investigation.items',
          value: { ...item, rowId: 'row-' + i },
        })) }],
      } }),
    })
    const valid = { catalogItemId: 'lab-cbc', indicationCode: 'fever' }
    const wrong = { serviceId: 'lab-cbc', indication: 'fever' }
    for (const [kind, rows, field] of [
      ['laboratory', [valid, wrong], 'catalogItemId'],
      ['laboratory', [{ catalogItemId: 'lab-cbc' }], 'indicationCode'],
      ['laboratory', [{ ...valid, indicationCode: 'not-in-catalog' }], 'indicationCode'],
      ['laboratory', [{ ...valid, catalogItemId: 'unknown-item' }], 'catalogItemId'],
      ['examination', [valid], 'serviceId'],
      ['imaging', [{ serviceId: 'synthetic' }], 'indication'],
    ] as const) {
      const rejected = await propose(kind, [...rows])
      expect(rejected.status, await rejected.clone().text()).toBe(400)
      expect(await rejected.text()).toContain(field)
    }
    const response = await propose('laboratory', [valid, valid, valid])
    expect(response.status, await response.clone().text()).toBe(200)
    const { groups, rev } = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
    const drafts = groups[0]!.agentDrafts
    const legacy = { ...drafts[1]!, value: { ...wrong, rowId: 'row-1' }, precheck: {
      ...drafts[1]!.precheck, status: 'blocked', issues: [{ code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID',
        message: '缺少 catalogItemId', severity: 'hard-block', source: 'schema' }],
    } }
    runtime.database.driver.prepare('UPDATE clinical_changeset_group SET agent_draft_json = ? WHERE group_id = ?')
      .run(JSON.stringify([drafts[0], legacy, drafts[2]]), groups[0]!.groupId)
    const adopted = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { ...subject, expectedRev: rev, scope: 'section', groupId: groups[0]!.groupId, draftIds: ['lab-0', 'lab-2'] } }),
    })
    expect(adopted.status, await adopted.clone().text()).toBe(200)
    const data = adoptClinicalChangesetResponseSchema.parse(await adopted.json()).data
    expect(data.adoptedEntries).toHaveLength(2)
    expect(data.changeset.groups[0]!.payload.items).toEqual([
      { rowId: 'row-0', catalogItemId: 'lab-cbc', indicationCode: 'fever' }, { ...valid, rowId: 'row-2' },
    ])
    expect(data.changeset.groups[0]!.agentDrafts.map(entry => entry.draftId)).toEqual(['lab-1'])
  })

  it('propagates Encounter version across groups, rejects external concurrent Encounter updates with 409, enforces legacy draft guard bypass, records drafting agents in Provenance, and signs clinical-note revisions', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    const definitiveSuggestion = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(), origin: ORIGIN },
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: 0, turnId: randomUUID(),
        proposals: [{ groupKind: 'diagnosis-set', entries: [{
          draftId: 'draft-confirmed', fieldPath: 'diagnosis.items', operation: 'list-add', rowId: 'dx-1',
          value: { catalogItemId: 'diagnosis-influenza', role: 'primary', verificationStatus: 'confirmed' },
        }] }],
      } }),
    })
    expect(definitiveSuggestion.status).toBe(400)

    // 1. 智能体提出草稿（包含病历、诊断、检验、处方 + 一条保持未采纳的辅助检查草稿）
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          turnId: 'turn-w3-6a-1',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [
                {
                  draftId: 'draft-note-cc',
                  fieldPath: 'clinicalNote.chiefComplaint',
                  operation: 'set',
                  value: '发热伴咽痛2天（智能体起草）',
                },
              ],
            },
            {
              groupKind: 'diagnosis-set',
              entries: [{
                draftId: 'draft-dx-1',
                fieldPath: 'diagnosis.items',
                operation: 'list-add',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'laboratory',
              entries: [{
                draftId: 'draft-lab-1',
                fieldPath: 'investigation.items',
                operation: 'list-add',
                rowId: 'lab-1',
                value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
              }],
            },
            {
              groupKind: 'prescription-sheet',
              entries: [{
                draftId: 'draft-rx-1',
                fieldPath: 'prescription.items',
                operation: 'list-add',
                rowId: 'rx-1',
                value: {
                  catalogItemId: 'medication-oseltamivir',
                  doseText: '75 mg',
                  frequencyCode: 'BID',
                  routeCode: 'PO',
                  quantity: 10,
                  courseDays: 5,
                },
              }],
            },
          ],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data.changeset

    // 2. 医生逐条采纳草稿（故意留下 draft-note-unadopted 未采纳），再补全病历必填字段
    const unselected = await issueDoctorAssistGrant(runtime, adminCookie, doctorSession.actor.practitionerRoleId!, ['clinical-changeset.propose'])
    const separate = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${unselected.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(), origin: ORIGIN },
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: proposed.rev, turnId: randomUUID(),
        proposals: [{ groupKind: 'clinical-note', entries: [{
          draftId: 'draft-note-unadopted', fieldPath: 'clinicalNote.auxiliaryExamination', operation: 'set', value: '未采纳智能体草稿内容绝不可落盘',
        }] }],
      } }),
    })
    let currentRev = proposeClinicalChangesetResponseSchema.parse(await separate.json()).data.changeset.rev
    for (const draftId of ['draft-note-cc', 'draft-dx-1', 'draft-lab-1', 'draft-rx-1']) {
      const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: currentRev,
            scope: 'entry',
            draftId,
          },
        }),
      })
      expect(adoptRes.status).toBe(200)
      currentRev = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data.changeset.rev
    }

    const completeNoteEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: currentRev,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: fullClinicalNoteEditOperations({
              chiefComplaint: '发热伴咽痛2天（智能体起草）',
            }),
          }, {
            groupKind: 'diagnosis-set',
            action: 'patch',
            operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1',
              value: { catalogItemId: 'diagnosis-influenza', role: 'primary', verificationStatus: 'confirmed' } }],
          }],
        },
      }),
    })
    expect(completeNoteEditRes.status).toBe(200)
    const readyChangeset = editClinicalChangesetResponseSchema.parse(await completeNoteEditRes.json()).data.changeset
    const noteGroup = readyChangeset.groups.find(g => g.groupKind === 'clinical-note')!
    const dxGroup = readyChangeset.groups.find(g => g.groupKind === 'diagnosis-set')!
    const labGroup = readyChangeset.groups.find(g => g.groupKind === 'investigation-batch')!
    const rxGroup = readyChangeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    const allIds = [noteGroup.groupId, dxGroup.groupId, labGroup.groupId, rxGroup.groupId]

    // 3. 跨切片验证旧草稿所有权守卫：外部直接调用旧草稿操作返回 409 CHANGESET_OWNS_DRAFT
    const directLegacyDoc = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
      },
    )
    expect(directLegacyDoc.status).toBe(409)
    expect(apiErrorSchema.parse(await directLegacyDoc.json())).toMatchObject({
      error: { code: 'CHANGESET_OWNS_DRAFT' },
    })

    const directLegacyRx = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
      },
    )
    expect(directLegacyRx.status).toBe(409)
    expect(apiErrorSchema.parse(await directLegacyRx.json())).toMatchObject({
      error: { code: 'CHANGESET_OWNS_DRAFT' },
    })

    // 4. 外部并发修改校验：传过期 Encounter 版本进行预演返回 409 EXPECTED_VERSION_CONFLICT
    const staleVersionPreview = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: readyChangeset.rev,
          selectedGroupIds: allIds,
          expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
        },
      }),
    })
    expect(staleVersionPreview.status).toBe(409)
    expect(apiErrorSchema.parse(await staleVersionPreview.json())).toMatchObject({
      error: { code: 'EXPECTED_VERSION_CONFLICT' },
    })

    // 5. 正常预演，随后验证预演过期（摘要不一致返回 409 CHANGESET_PREVIEW_STALE）
    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: readyChangeset.rev,
          selectedGroupIds: allIds,
        },
      }),
    })
    expect(previewRes.status).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    expect(preview.groups.flatMap(g => g.issues)).toEqual([])
    expect(preview.canSign).toBe(true)

    expect(preview.unadoptedAgentDraftCount).toBe(1)
    const staleDigestSign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: readyChangeset.rev,
          selectedGroupIds: allIds,
          previewDigest: 'f'.repeat(64),
        },
      }),
    })
    expect(staleDigestSign.status).toBe(409)
    expect(apiErrorSchema.parse(await staleDigestSign.json())).toMatchObject({
      error: { code: 'CHANGESET_PREVIEW_STALE' },
    })

    // 6. 正式签批：内部执行器显式绕过旧草稿所有权守卫，确认诊断递增就诊版本并传导给检查与处方组
    const signIdempotencyKey = randomUUID()
    const signBody = JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: started.caseId,
        expectedRev: readyChangeset.rev,
        selectedGroupIds: allIds,
        previewDigest: preview.payloadDigest,
      },
    })
    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, signIdempotencyKey),
      body: signBody,
    })
    expect(signRes.status).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data
    expect(signed.groups.map(g => ({ kind: g.groupKind, status: g.status, error: g.error }))).toEqual([
      { kind: 'clinical-note', status: 'committed', error: null },
      { kind: 'diagnosis-set', status: 'committed', error: null },
      { kind: 'investigation-batch', status: 'committed', error: null },
      { kind: 'prescription-sheet', status: 'committed', error: null },
    ])
    expect(signed.outcome).toBe('committed')
    expect(signed.changeset.status).toBe('open')

    // 幂等重放验证
    const replaySignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, signIdempotencyKey),
      body: signBody,
    })
    expect(replaySignRes.status).toBe(200)
    expect(signClinicalChangesetResponseSchema.parse(await replaySignRes.json()).data.runId).toBe(signed.runId)

    const reread = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    const successors = reread.groups.filter(g => g.groupKind === 'clinical-note' && g.status === 'draft')
    expect(successors).toHaveLength(1)
    expect(successors[0]).toMatchObject({
      groupId: signed.changeset.groups.find(g => g.status === 'draft')!.groupId,
      lockedFieldPaths: noteGroup.lockedFieldPaths,
      agentDrafts: noteGroup.agentDrafts,
    })
    expect(successors[0]!.payload).toEqual({})
    expect(reread.groups.flatMap(g => g.agentDrafts)).toEqual(noteGroup.agentDrafts)
    expect(noteGroup.agentDrafts.map(d => d.draftId)).toEqual(['draft-note-unadopted'])

    // 7. 验证未采纳智能体草稿未写入已签病历，且四组生成的 FHIR Provenance 均登记了起草智能体参与者
    const caseDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(caseDetail.clinicalDocument?.signed).toHaveLength(1)
    expect(caseDetail.clinicalDocument?.signed[0]?.content.chiefComplaint).toBe('发热伴咽痛2天（智能体起草）')
    expect(caseDetail.clinicalDocument?.signed[0]?.content.auxiliaryExamination).toBeUndefined()
    expect(caseDetail.diagnosis?.confirmation?.entries.some(e => e.role === 'primary')).toBe(true)
    expect(caseDetail.laboratoryRequests?.requests).toHaveLength(1)
    expect(caseDetail.medicationConclusion?.prescriptions?.[0]?.items).toHaveLength(1)

    const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    for (const outcome of signed.groups) {
      const receiptData = outcome.receipt?.data as { readonly provenanceId?: string } | undefined
      expect(receiptData?.provenanceId, outcome.groupKind).toBeTruthy()
      const provenance = fhirResourceSchema.parse(
        runtime.fhir.read(repoCtx, 'Provenance', receiptData!.provenanceId!),
      )
      const agents = provenance.agent as Array<{
        readonly role?: Array<{ readonly text?: string }>
        readonly who?: { readonly reference?: string; readonly identifier?: { readonly value?: string } }
      }>
      expect(agents.some(a => a.who?.reference?.startsWith('Practitioner/'))).toBe(true)
      expect(agents.some(agent => agent.who?.identifier?.value === unselected.agentActorId)).toBe(false)
      expect(agents.some(a => (
        a.who?.identifier?.value === grant.agentActorId
        && a.role?.some(r => r.text === 'Drafting agent')
      )), `${outcome.groupKind} Provenance should record drafting agent`).toBe(true)
    }

    // 8. 验证冻结字段与 saga_definition_version 持久化且被触发器保护不可修改
    const frozenRow = runtime.database.driver.prepare(`
      SELECT saga_definition_version, execution_binding, catalog_operation_id, command_operation,
        execution_idempotency_key, frozen_payload_sha256, approved_by_actor_id,
        approved_by_practitioner_role_id, attempt_actor_id, attempt_practitioner_role_id
      FROM clinical_changeset_group
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = ?
    `).get(noteGroup.groupId) as Record<string, string | null>
    expect(frozenRow).toMatchObject({
      saga_definition_version: CHANGESET_SAGA_DEFINITION_VERSION,
      execution_binding: 'internal-command',
      catalog_operation_id: 'encounter.clinical-document.sign',
      command_operation: 'clinical-document.sign',
      execution_idempotency_key: `changeset:${readyChangeset.changesetId}:g${noteGroup.groupId}:r${readyChangeset.rev}`,
      approved_by_practitioner_role_id: doctorSession.actor.practitionerRoleId,
      attempt_practitioner_role_id: doctorSession.actor.practitionerRoleId,
    })
    expect(() => runtime.database.driver.prepare(`
      UPDATE clinical_changeset_group SET payload_json = '{"tampered":true}' WHERE group_id = ?
    `).run(noteGroup.groupId)).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 9. 已有根病历时新建 clinical-note 组走修订（clinical-document.revise）
    const adoptRemaining = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: reread.rev,
          scope: 'entry', groupId: successors[0]!.groupId, draftId: 'draft-note-unadopted',
        },
      }),
    })
    expect(adoptRemaining.status).toBe(200)
    const adopted = adoptClinicalChangesetResponseSchema.parse(await adoptRemaining.json()).data.changeset
    const reviseEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: adopted.rev,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{
              kind: 'set',
              fieldPath: 'clinicalNote.assessment',
              value: '流行性感冒（修订补充评估意见）',
            }],
          }],
        },
      }),
    })
    expect(reviseEditRes.status).toBe(200)
    const reviseChangeset = editClinicalChangesetResponseSchema.parse(await reviseEditRes.json()).data.changeset
    const reviseGroup = reviseChangeset.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!

    const revisePreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: reviseChangeset.rev,
          selectedGroupIds: [reviseGroup.groupId],
        },
      }),
    })
    expect(revisePreviewRes.status).toBe(200)
    const revisePreview = previewClinicalChangesetSignResponseSchema.parse(await revisePreviewRes.json())
    expect(revisePreview.groups[0]?.catalogOperationId).toBe('clinical-document.revise')
    expect(revisePreview.groups[0]?.commandOperation).toBe('clinical-document.revise')

    const reviseSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: reviseChangeset.rev,
          selectedGroupIds: [reviseGroup.groupId],
          previewDigest: revisePreview.payloadDigest,
          expectedVersions: Object.fromEntries(Object.entries(revisePreview.expectedVersions).reverse()),
        },
      }),
    })
    expect(reviseSignRes.status).toBe(200)
    const revisedSigned = signClinicalChangesetResponseSchema.parse(await reviseSignRes.json()).data
    expect(revisedSigned.outcome).toBe('committed')
    expect(revisedSigned.groups[0]?.catalogOperationId).toBe('clinical-document.revise')
    const detailAfterRevise = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(detailAfterRevise.clinicalDocument?.signed).toHaveLength(2)
    expect(detailAfterRevise.clinicalDocument?.signed[1]?.content.assessment).toBe('流行性感冒（修订补充评估意见）')
    expect(detailAfterRevise.clinicalDocument?.signed[0]).toEqual(caseDetail.clinicalDocument?.signed[0])
    expect(detailAfterRevise.clinicalDocument?.signed[1]?.content.auxiliaryExamination).toBe('未采纳智能体草稿内容绝不可落盘')
    expect(revisedSigned.groups.map(g => g.groupId)).toEqual([successors[0]!.groupId])
    expect(revisedSigned.changeset.groups.filter(g => g.status === 'draft')).toEqual([])
  })

  it('executes medication-conclusion, examination, imaging, and pathology groups via changeset sign', async () => {
    // 1. 无需用药（medication-conclusion）+ 功能检查（examination）
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'examination',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items',
                rowId: 'exam-1',
                value: { serviceId: 'examination-ecg-12-lead', indication: '发热伴心悸查心电图' },
              }],
            },
            {
              groupKind: 'medication-conclusion',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
                { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '症状轻微，建议观察' },
              ],
            },
          ],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const ids = cs.groups.map(g => g.groupId)

    const prevRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: ids,
        },
      }),
    })
    expect(prevRes.status).toBe(200)
    const prev = previewClinicalChangesetSignResponseSchema.parse(await prevRes.json())
    expect(prev.canSign).toBe(true)

    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: ids,
          previewDigest: prev.payloadDigest,
        },
      }),
    })
    expect(signRes.status).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data
    expect(signed.outcome).toBe('committed')
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(detail.examinationRequests?.requests).toHaveLength(1)
    expect(detail.medicationConclusion?.noMedication).toBeDefined()

    // 2. 放射（imaging）与病理（pathology）检查组
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-6a-img-path-'))
    cleanups.push(async () => { await rm(dir, { force: true, recursive: true }) })
    const imgAssetDir = join(dir, 'imaging-assets')
    const imgCatalogDir = join(dir, 'imaging-catalog')
    const pathAssetDir = join(dir, 'pathology-assets')
    const pathCatalogDir = join(dir, 'pathology-catalog')

    await installSyntheticImagingAssets({
      assetDirectory: imgAssetDir,
      assets: [{ assetId: 'syn-clear-cxr', examCode: 'chest-radiograph' }],
      catalogDirectory: imgCatalogDir,
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [18, 89],
          assets: { 'chest-radiograph': 'syn-clear-cxr' },
          finding: 'negative',
          id: 'w3-6a-clear',
          indexConditionCodes: [acuteBronchitis.code, lungCancer.code],
          label: '正常胸片',
        }],
        ruleVersion: 1,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })
    await installSyntheticPathologySlides({
      assetDirectory: pathAssetDir,
      catalogDirectory: pathCatalogDir,
      slides: [{ assetId: 'syn-slide-luminal' }],
    })

    const bundle = breastCaseBundle({
      er: receptorPositive,
      name: 'W3-6a 病理放射测试患者',
      procedures: [lumpectomy],
    })
    const imgBundle = caseBundle({
      birthDate: '1975-01-01',
      gender: 'male',
      index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
      name: 'W3-6a 放射测试患者',
    })
    const imgPathRuntime = await createChangesetEnabledRuntime(cleanups, {
      demoPassword: 'Synthetic-Demo-Password-2026!',
      imagingAssetDirectory: imgAssetDir,
      imagingCatalogDirectory: imgCatalogDir,
      pathologyAssetDirectory: pathAssetDir,
      pathologyCatalogDirectory: pathCatalogDir,
      syntheaProvider: new SequenceSyntheaProvider([imgBundle, bundle]),
    })
    const admin = await signInAdmin(imgPathRuntime)

    // 放射病例
    const imgCaseId = await generateCase(imgPathRuntime, admin)
    await prepareImaging(imgPathRuntime, admin, [imgCaseId])
    const imgVisit = await startConsultation(imgPathRuntime, admin, imgCaseId)
    const imgEditRes = await imgPathRuntime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(imgVisit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: imgVisit.outpatientCaseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'imaging',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items',
                rowId: 'img-1',
                value: { serviceId: 'imaging-chest-radiograph', indication: '持续咳嗽行胸部正侧位片' },
              }],
            },
          ],
        },
      }),
    })
    expect(imgEditRes.status).toBe(200)
    const imgCs = editClinicalChangesetResponseSchema.parse(await imgEditRes.json()).data.changeset
    const imgPrev = previewClinicalChangesetSignResponseSchema.parse(await (await imgPathRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(imgVisit.doctor),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: imgVisit.outpatientCaseId,
            expectedRev: imgCs.rev,
            selectedGroupIds: imgCs.groups.map(g => g.groupId),
          },
        }),
      },
    )).json())
    expect(imgPrev.canSign).toBe(true)
    const imgSignRes = await imgPathRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(imgVisit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: imgVisit.outpatientCaseId,
          expectedRev: imgCs.rev,
          selectedGroupIds: imgCs.groups.map(g => g.groupId),
          previewDigest: imgPrev.payloadDigest,
        },
      }),
    })
    expect(imgSignRes.status).toBe(200)
    expect(signClinicalChangesetResponseSchema.parse(await imgSignRes.json()).data.outcome).toBe('committed')

    // 病理病例
    const pathCaseId = await generateCase(imgPathRuntime, admin)
    await preparePathology(imgPathRuntime, admin, [pathCaseId])
    const pathVisit = await startConsultation(imgPathRuntime, admin, pathCaseId)
    const pathEditRes = await imgPathRuntime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(pathVisit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: pathVisit.outpatientCaseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations({
              menstrualHistory: '已绝经4年。',
              obstetricHistory: 'G1P1，顺产。',
            }) },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'pathology',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items',
                rowId: 'path-1',
                value: {
                  serviceId: 'pathology-breast-slide-consultation',
                  purpose: '外院手术标本切片会诊复核',
                  sourceProcedureReference: 'urn:uuid:procedure-0',
                },
              }],
            },
          ],
        },
      }),
    })
    expect(pathEditRes.status).toBe(200)
    const pathCs = editClinicalChangesetResponseSchema.parse(await pathEditRes.json()).data.changeset
    const pathPrev = previewClinicalChangesetSignResponseSchema.parse(await (await imgPathRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(pathVisit.doctor),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: pathVisit.outpatientCaseId,
            expectedRev: pathCs.rev,
            selectedGroupIds: pathCs.groups.map(g => g.groupId),
          },
        }),
      },
    )).json())
    expect(pathPrev.canSign).toBe(true)
    const pathSignRes = await imgPathRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(pathVisit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: pathVisit.outpatientCaseId,
          expectedRev: pathCs.rev,
          selectedGroupIds: pathCs.groups.map(g => g.groupId),
          previewDigest: pathPrev.payloadDigest,
        },
      }),
    })
    expect(pathSignRes.status).toBe(200)
    expect(signClinicalChangesetResponseSchema.parse(await pathSignRes.json()).data.outcome).toBe('committed')
  })

  it('rolls back clinical-note micro-steps atomically on sign failure with zero residual draft, preview, or receipt', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [{ groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() }],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = cs.groups[0]!.groupId

    const prev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: [noteId],
          },
        }),
      },
    )).json())
    expect(prev.canSign).toBe(true)

    // 在病历签署步骤前注入故障（草稿与签署预览步骤均已在该外层事务中执行）
    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposalService.setTestHooks?.({
      onBeforeClinicalNoteStep: (step) => {
        if (step === 'sign') {
          throw new Error('Injected crash right before clinical-document.sign')
        }
      },
    })

    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [noteId],
          previewDigest: prev.payloadDigest,
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(signRes.status).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data
    expect(signed.outcome).toBe('partial-attention-required')
    expect(signed.changeset.status).toBe('attention-required')
    expect(signed.changeset.attentionReason).toBe('group-failed')
    expect(signed.groups[0]?.status).toBe('failed')

    // 库中不留下该组的病历草稿、签署预览或微步骤回执
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM clinical_document_draft WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM clinical_document_sign_preview WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })
    expect(runtime.database.driver.prepare(`
      SELECT COUNT(*) AS cnt FROM command_receipt
      WHERE operation IN ('clinical-document.save-draft', 'clinical-document.preview-sign', 'clinical-document.sign')
    `).get()).toEqual({ cnt: 0 })

    // 完诊门禁不因残留旧病历草稿触发 no-pending-drafts 未满足
    const completion = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(completion.items.find(item => item.code === 'no-pending-drafts')?.status).toBe('complete')
  })

  it('enforces semantic lock 409 CHANGESET_EXECUTING across mutations and care-team.transfer, and rolls back on 409 CHANGESET_FENCING_LOST', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const peerDoctor = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'organization-clinmesh',
      displayName: '测试同科室接班医生',
      email: `peer-doc-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
    })
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 先查当前活跃照护团队记录以便尝试转交
    const careTeamListRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(careTeamListRes.status).toBe(200)
    const careTeamBody = listCareTeamAssignmentsResponseSchema.parse(await careTeamListRes.json())
    const activeAssignment = careTeamBody.assignments.find(item => item.status === 'active')!
    expect(activeAssignment).toBeDefined()

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
          ],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = cs.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const dxId = cs.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId

    const prev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: [noteId],
          },
        }),
      },
    )).json())

    // 1. 冻结后暂停执行，验证执行期间并发 edit/propose/adopt/dismiss/sign 与 care-team.transfer 一律返回 409 CHANGESET_EXECUTING
    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let releaseExecution!: () => void
    const enteredFreeze = new Promise<void>(resolve => {
      proposalService.setTestHooks?.({
        onAfterFreeze: async () => {
          resolve()
          await new Promise<void>(r => { releaseExecution = r })
        },
      })
    })

    const signPromise = runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [noteId],
          previewDigest: prev.payloadDigest,
        },
      }),
    })
    await enteredFreeze

    const concurrentEdit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '并发写入' }],
          }],
        },
      }),
    })
    expect(concurrentEdit.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentEdit.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    const concurrentPropose = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          turnId: 'turn-concurrent',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{ fieldPath: 'clinicalNote.followUp', operation: 'set', value: '并发草稿' }],
          }],
        },
      }),
    })
    expect(concurrentPropose.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentPropose.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    const concurrentAdopt = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          scope: 'all',
        },
      }),
    })
    expect(concurrentAdopt.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentAdopt.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    const concurrentDismiss = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          mode: 'turn',
          turnId: 'turn-concurrent',
        },
      }),
    })
    expect(concurrentDismiss.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentDismiss.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    const concurrentSign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [noteId],
          previewDigest: prev.payloadDigest,
        },
      }),
    })
    expect(concurrentSign.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentSign.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    const concurrentTransfer = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedAssignmentId: activeAssignment.assignmentId,
          targetPractitionerRoleId: peerDoctor.practitionerRoleId,
          reason: '签批执行期间尝试转交应被拒',
        },
      }),
    })
    expect(concurrentTransfer.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentTransfer.json())).toMatchObject({ error: { code: 'CHANGESET_EXECUTING' } })

    releaseExecution()
    const signResult = await signPromise
    expect(signResult.status).toBe(200)
    const afterNoteSign = signClinicalChangesetResponseSchema.parse(await signResult.json()).data

    // 2. 提交前栅栏失败（409 CHANGESET_FENCING_LOST）整组回滚：诊断确认完全回滚，变更进入 attention-required (fencing-lost)
    const dxPrev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: afterNoteSign.changeset.rev,
            selectedGroupIds: [dxId],
          },
        }),
      },
    )).json())

    proposalService.setTestHooks?.({
      onBeforeGroupCommit: ({ groupId }) => {
        // 模拟提交前栅栏失守：组状态已不再处于 executing
        runtime.database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET status = 'failed', error_json = '{"code":"SIMULATED_TAKEOVER"}'
          WHERE group_id = ?
        `).run(groupId)
      },
    })
    const fencingSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: afterNoteSign.changeset.rev,
          selectedGroupIds: [dxId],
          previewDigest: dxPrev.payloadDigest,
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(fencingSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await fencingSignRes.json())).toMatchObject({
      error: { code: 'CHANGESET_FENCING_LOST' },
    })

    // 确认诊断未落盘（整组事务回滚），变更进入 attention-required (fencing-lost)
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM diagnosis_confirmation WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })
    const afterFencing = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    expect(afterFencing.status).toBe('attention-required')
    expect(afterFencing.attentionReason).toBe('fencing-lost')
    expect(afterFencing.groups.find(g => g.groupId === dxId)?.status).toBe('failed')
  })

  it('第二项检验目录无效时，预演将拦截定位到失败行并保留同批第一项', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const subject = { subjectKind: 'outpatient', subjectId: started.caseId }
    const edit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: {
        ...subject, expectedRev: 0, edits: [
          { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
          { groupKind: 'diagnosis-set', action: 'patch', operations: [{
            kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx',
            value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
          }] },
          { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch',
            operations: ['lab-cbc', 'lab-missing'].map((catalogItemId, index) => ({
              kind: 'upsert-row', fieldPath: 'investigation.items', rowId: `lab-${index + 1}`,
              value: { catalogItemId, indicationCode: 'fever' },
            })),
          },
        ],
      } }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({ input: { ...subject, expectedRev: cs.rev, selectedGroupIds: cs.groups.map(group => group.groupId) } }),
    })
    const preview = previewClinicalChangesetSignResponseSchema.parse(await response.json())
    expect(preview.canSign).toBe(false)
    expect(preview.groups.find(group => group.groupKind === 'investigation-batch')?.issues).toMatchObject([
      { severity: 'hard-block', overridable: false, fieldPath: 'investigation.items[lab-2]' },
    ])
    const reload = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    expect((await reload()).lastPreview).toEqual(preview)
    const doctor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const proposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    expect(() => proposal.readChangeset({ ...doctor, epoch: 'epoch-2' }, {
      subjectKind: 'outpatient', subjectId: started.caseId,
    })).toThrow(/未找到指定门诊病例/u)
    const replacePreview = runtime.database.driver.prepare('UPDATE clinical_changeset SET last_preview_json = ? WHERE changeset_id = ?')
    replacePreview.run(JSON.stringify({ ...preview, subjectId: 'another-case' }), cs.changesetId)
    expect((await reload()).lastPreview).toBeNull()
    replacePreview.run(JSON.stringify(preview), cs.changesetId)
    const lab = cs.groups.find(group => group.groupKind === 'investigation-batch')!
    runtime.database.driver.prepare('UPDATE clinical_changeset_group SET payload_json = ? WHERE group_id = ?')
      .run(JSON.stringify(lab.payload).replace('lab-missing', 'lab-cbc'), lab.groupId)
    expect(await reload()).toMatchObject({ rev: cs.rev, lastPreview: null })
  })

  it('stops on group failure, rolls back multi-item investigation-batch atomically, reverts queued groups to draft, and avoids duplicate orders upon re-signing', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    // 准备 4 组：病历、诊断、包含 2 项检验的检查组、处方
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'laboratory',
              action: 'patch',
              operations: [
                {
                  kind: 'upsert-row',
                  fieldPath: 'investigation.items',
                  rowId: 'lab-1',
                  value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
                },
                {
                  kind: 'upsert-row',
                  fieldPath: 'investigation.items',
                  rowId: 'lab-2',
                  value: { catalogItemId: 'lab-crp', indicationCode: 'fever' },
                },
              ],
            },
            {
              groupKind: 'prescription-sheet',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-1',
                value: {
                  catalogItemId: 'medication-oseltamivir',
                  doseText: '75 mg',
                  frequencyCode: 'BID',
                  routeCode: 'PO',
                  quantity: 10,
                  courseDays: 5,
                },
              }],
            },
          ],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = cs.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const dxId = cs.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId
    const labId = cs.groups.find(g => g.groupKind === 'investigation-batch')!.groupId
    const rxId = cs.groups.find(g => g.groupKind === 'prescription-sheet')!.groupId
    const allIds = [noteId, dxId, labId, rxId]

    const prev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: allIds,
          },
        }),
      },
    )).json())
    expect(prev.canSign).toBe(true)

    // 在检验组第 2 项（index=1）注入失败：第 1 项 lab-cbc 已在同组事务内执行，须随整组完整回滚
    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposalService.setTestHooks?.({
      onBeforeInvestigationItem: (index) => {
        if (index === 1) {
          throw new Error('Injected failure on second laboratory item in batch')
        }
      },
    })
    const partialRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: allIds,
          previewDigest: prev.payloadDigest,
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(partialRes.status).toBe(200)
    const partial = signClinicalChangesetResponseSchema.parse(await partialRes.json()).data
    expect(partial.outcome).toBe('partial-attention-required')
    expect(partial.changeset.status).toBe('attention-required')
    expect(partial.changeset.attentionReason).toBe('group-failed')
    expect(partial.groups.map(g => [g.groupKind, g.status])).toEqual([
      ['clinical-note', 'committed'],
      ['diagnosis-set', 'committed'],
      ['investigation-batch', 'failed'],
      ['prescription-sheet', 'draft'],
    ])

    // 检验组第 1 项已完整回滚（零部分提交、零残留旧草稿），且处方未执行
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM laboratory_request WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM laboratory_request_state WHERE case_id = ? AND draft_catalog_item_id IS NOT NULL',
    ).get(started.caseId)).toEqual({ cnt: 0 })
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM prescription WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })

    // 存在 failed 组时发起新的签批返回 409 CHANGESET_ATTENTION_REQUIRED
    const blockedSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: partial.changeset.rev,
          selectedGroupIds: [rxId],
          previewDigest: 'b'.repeat(64),
        },
      }),
    })
    expect(blockedSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedSignRes.json())).toMatchObject({
      error: { code: 'CHANGESET_ATTENTION_REQUIRED' },
    })

    // 模拟将失败内部检验组退回草稿（触发器允许 internal-command failed -> draft），修复后重签不重复开立第 1 项
    runtime.database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft', run_id = NULL, saga_definition_version = NULL, execution_binding = NULL,
          catalog_operation_id = NULL, command_operation = NULL, execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL, approved_by_actor_id = NULL, approved_by_practitioner_role_id = NULL,
          approved_at = NULL, clinical_override_json = NULL, attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL, frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL, lease_version = 0, reconciliation_state = NULL,
          receipt_json = NULL, error_json = NULL
      WHERE group_id = ?
    `).run(labId)
    runtime.database.driver.prepare(`
      UPDATE clinical_changeset SET status = 'open', attention_reason = NULL, rev = rev + 1
      WHERE changeset_id = ?
    `).run(cs.changesetId)

    const reopened = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    const retryPrev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: reopened.rev,
            selectedGroupIds: [labId, rxId],
          },
        }),
      },
    )).json())
    expect(retryPrev.canSign).toBe(true)

    const retrySign = signClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/sign',
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: reopened.rev,
            selectedGroupIds: [labId, rxId],
            previewDigest: retryPrev.payloadDigest,
          },
        }),
      },
    )).json()).data
    expect(retrySign.groups.map(g => ({ kind: g.groupKind, status: g.status, error: g.error }))).toEqual([
      { kind: 'investigation-batch', status: 'committed', error: null },
      { kind: 'prescription-sheet', status: 'committed', error: null },
    ])
    expect(retrySign.outcome).toBe('committed')
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM laboratory_request WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 2 })
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM prescription WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 1 })
  })

  it.each(['equivalent preview', 'new baseline', 'between groups', 'degraded replay'])('guards sign interleaving: %s', async (race) => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const subject = { subjectKind: 'outpatient', subjectId: started.caseId }
    const edit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { ...subject, expectedRev: 0, edits: [
        { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
        { groupKind: 'diagnosis-set', action: 'patch', operations: [{
          kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1',
          value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
        }] },
      ] } }),
    })
    expect(edit.status).toBe(200)
    const cs = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const input = { ...subject, expectedRev: cs.rev, selectedGroupIds: cs.groups.map(group => group.groupId) }
    const preview = async () => {
      const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST', headers: previewHeaders(doctorCookie), body: JSON.stringify({ input }),
      })
      expect(response.status).toBe(200)
      return previewClinicalChangesetSignResponseSchema.parse(await response.json())
    }
    const changeEncounter = () => {
      const context = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
      const encounter = runtime.fhir.read(context, 'Encounter', started.encounterId)
      runtime.fhir.update(context, encounter, encounter.meta!.versionId!)
    }
    const service = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    const acquisitionMs = race === 'degraded replay' ? 81 : 80
    service.setTestHooks?.({ nowMs: () => runtime.database.driver.inTransaction ? acquisitionMs : 0 })
    const first = await preview()
    expect(first.degraded).toBe(race === 'degraded replay')
    let replayedGroups = 0
    if (race === 'degraded replay') {
      runtime.workflow.businessClock.advanceTo(
        { workspaceId: 'workspace-demo', epoch: 'epoch-1' }, new Date(Date.parse(first.checkedAt) + 1000).toISOString(),
      )
    }
    const before = snapshotDatabaseCounts(runtime)
    service.setTestHooks?.(race === 'degraded replay' ? { onPreviewGroupStart: () => { replayedGroups++ } }
      : race === 'between groups' ? { onBetweenGroups: changeEncounter } : {
      nowMs: () => 0,
      onBeforeFreeze: async () => {
        runtime.workflow.businessClock.advanceTo(
          { workspaceId: 'workspace-demo', epoch: 'epoch-1' }, new Date(Date.parse(first.checkedAt) + 1000).toISOString(),
        )
        if (race === 'new baseline') changeEncounter()
        const second = await preview()
        if (race === 'new baseline') {
          expect(second.payloadDigest).not.toBe(first.payloadDigest)
        } else {
          expect(second.checkedAt).not.toBe(first.checkedAt)
          expect(second.payloadDigest).toBe(first.payloadDigest)
        }
      },
    })
    const signed = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { ...input, previewDigest: first.payloadDigest } }),
    })
    service.setTestHooks?.(undefined)
    if (race === 'equivalent preview' || race === 'degraded replay') {
      if (race === 'degraded replay') expect(replayedGroups).toBe(2)
      expect(signed.status, await signed.clone().text()).toBe(200)
      expect(signClinicalChangesetResponseSchema.parse(await signed.json()).data.groups.map(g => g.status))
        .toEqual(['committed', 'committed'])
      return
    }
    expect(signed.status).toBe(409)
    const between = race === 'between groups'
    expect(apiErrorSchema.parse(await signed.json()).error.code)
      .toBe(between ? 'EXPECTED_VERSION_CONFLICT' : 'CHANGESET_PREVIEW_STALE')
    expect(runtime.database.driver.prepare(
      'SELECT status FROM clinical_changeset_group WHERE changeset_id = ? ORDER BY step_no',
    ).all(cs.changesetId)).toEqual(between ? [{ status: 'committed' }, { status: 'failed' }] : [{ status: 'draft' }, { status: 'draft' }])
    expect(tableRowCount(runtime, 'signed_clinical_document')).toBe(before.signed_clinical_document! + Number(between))
    expect(tableRowCount(runtime, 'diagnosis_confirmation')).toBe(before.diagnosis_confirmation)
    expect(tableRowCount(runtime, 'diagnosis_state')).toBe(before.diagnosis_state)
  })

  it.each([[false, false], [true, false], [false, true]] as const)('refuses to bypass medication allergy hard safety blocks via clinicalOverride and blocks external concurrent Encounter edits during sign (degraded=%s, concurrent=%s)', async (degraded, concurrent) => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    // 给患者登记奥司他韦过敏（硬性药事安全红线）
    const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const registerAllergy = () => runtime.fhir.create(repoCtx, {
      resourceType: 'AllergyIntolerance',
      id: `allergy-${randomUUID()}`,
      clinicalStatus: {
        coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }],
      },
      verificationStatus: {
        coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }],
      },
      category: ['medication'],
      code: {
        coding: [{ code: 'OSELTAMIVIR', display: '磷酸奥司他韦胶囊过敏' }],
        text: '磷酸奥司他韦胶囊过敏',
      },
      patient: { reference: `Patient/${started.patientId}` },
    })

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
            {
              groupKind: 'prescription-sheet',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-safe',
                value: {
                  catalogItemId: 'medication-acetaminophen',
                  doseText: '0.5 g',
                  frequencyCode: 'PRN',
                  routeCode: 'PO',
                  quantity: 3,
                },
              }, {
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-1',
                value: {
                  catalogItemId: 'medication-oseltamivir',
                  doseText: '75 mg',
                  frequencyCode: 'BID',
                  routeCode: 'PO',
                  quantity: 10,
                  courseDays: 5,
                },
              }],
            },
          ],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const ids = cs.groups.map(g => g.groupId)

    // 1. 预演检出不可越权的过敏硬性拦截（canSign === false, overridable === false）
    const proposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let clock = 0
    proposal.setTestHooks?.({ nowMs: () => (clock += degraded ? 90 : 0) })
    const previewWindow = async () => previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: ids,
          },
        }),
      },
    )).json())
    const firstWindow = await previewWindow()
    expect(firstWindow.canSign).toBe(true)
    const readLatest = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!.lastPreview
    registerAllergy()
    const publications: (typeof firstWindow)[] = []
    if (concurrent) {
      proposal.setTestHooks?.({
        onBeforeClearMatchingPreview: async () => { publications.push(await previewWindow()) },
      })
    }
    const changed = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: cs.rev,
        selectedGroupIds: ids, previewDigest: firstWindow.payloadDigest,
      } }),
    })
    expect(changed.status).toBe(409)
    expect(apiErrorSchema.parse(await changed.json()).error).toMatchObject({
      code: degraded ? 'MEDICATION_ALLERGY_CONFLICT' : 'PRESCRIPTION_ALLERGY_CONFLICT',
      details: { groupId: cs.groups.find(group => group.groupKind === 'prescription-sheet')!.groupId, overridable: false },
    })
    if (concurrent) {
      expect(publications).toHaveLength(1)
      expect(publications[0]!.rev).toBe(firstWindow.rev)
      expect(publications[0]!.payloadDigest).not.toBe(firstWindow.payloadDigest)
      expect(await readLatest()).toEqual(publications[0])
      return
    }
    expect(await readLatest()).toBeNull()
    const prev = await previewWindow()
    proposal.setTestHooks?.(undefined)
    expect(prev.degraded).toBe(degraded)
    expect(prev.canSign).toBe(false)
    const rxPrev = prev.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(rxPrev.status).toBe('blocked')
    expect(rxPrev.issues.filter(issue => issue.severity === 'hard-block').map(issue => issue.message))
      .toEqual(Array(degraded ? 2 : 1).fill('磷酸奥司他韦胶囊与已确认的有效药物过敏冲突。'))
    expect(rxPrev.issues.some(issue => issue.severity === 'hard-block' && !issue.overridable)).toBe(true)
    expect(rxPrev.issues.filter(issue => issue.severity === 'hard-block').map(issue => issue.fieldPath))
      .toEqual(degraded ? ['prescription.items[rx-1]', 'prescription.items[rx-1]'] : ['prescription.items[rx-1]'])
    expect(prev.expectedVersions).toEqual(firstWindow.expectedVersions)
    const oldWindow = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: cs.rev,
        selectedGroupIds: ids, previewDigest: firstWindow.payloadDigest,
      } }),
    })
    expect(oldWindow.status).toBe(409)
    expect(apiErrorSchema.parse(await oldWindow.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
    expect(await readLatest()).toEqual(prev)
    expect(prev.payloadDigest).not.toBe(firstWindow.payloadDigest)

    // 2. 即使附带 clinicalOverride 理由也绝不可放行药事安全硬拦截（返回 409，零处方签发）
    const overrideSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: ids,
          previewDigest: prev.payloadDigest,
          clinicalOverride: {
            acknowledgedAlerts: ['ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION'],
            note: '尝试用临床理由绕过药物过敏硬拦截',
            reasonCode: 'clinical-judgement',
          },
        },
      }),
    })
    expect(overrideSignRes.status).toBe(409)
    expect(tableRowCount(runtime, 'signed_clinical_document')).toBe(0)
    expect(runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM prescription WHERE case_id = ?',
    ).get(started.caseId)).toEqual({ cnt: 0 })

    // 3. 预演后外部并发修改 Encounter 版本 -> 签批不盲读最新库版本，触发 409 EXPECTED_VERSION_CONFLICT
    const noteId = cs.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const notePrev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: [noteId],
          },
        }),
      },
    )).json())
    expect(notePrev.canSign).toBe(true)

    // 外部直接更新 Encounter 递增其 versionId
    const enc = runtime.fhir.read(repoCtx, 'Encounter', started.encounterId)
    const updated = runtime.fhir.update(repoCtx, { ...enc }, enc.meta!.versionId!)
    expect(await readLatest()).toBeNull()
    const selection = {
      subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: cs.rev, selectedGroupIds: [noteId],
    }
    const signNote = (previewDigest: string, expectedVersions?: Record<string, string>) =>
      runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
        method: 'POST', headers: commandHeaders(doctorCookie),
        body: JSON.stringify({ input: { ...selection, previewDigest, expectedVersions } }),
      })
    const state = () => ({
      counts: snapshotDatabaseCounts(runtime),
      changeset: runtime.database.driver.prepare('SELECT status, rev FROM clinical_changeset WHERE changeset_id = ?').get(cs.changesetId),
      group: runtime.database.driver.prepare('SELECT status, run_id, frozen_expected_versions_json FROM clinical_changeset_group WHERE group_id = ?').get(noteId),
    })
    const before = state()
    const latest = { [`Encounter/${started.encounterId}`]: updated.meta!.versionId! }
    const concurrentEncounterSignRes = await signNote(notePrev.payloadDigest)
    expect(concurrentEncounterSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await concurrentEncounterSignRes.json())).toMatchObject({
      error: { code: 'EXPECTED_VERSION_CONFLICT' },
    })
    expect(state()).toEqual(before)
    const substituted = await signNote(notePrev.payloadDigest, latest)
    expect(substituted.status).toBe(409)
    expect(apiErrorSchema.parse(await substituted.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
    expect(state()).toEqual(before)

    const refreshed = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST', headers: previewHeaders(doctorCookie), body: JSON.stringify({ input: selection }),
      },
    )).json())
    expect(refreshed.expectedVersions).toEqual(latest)
    expect(refreshed.payloadDigest).not.toBe(notePrev.payloadDigest)
    const oldPage = await signNote(notePrev.payloadDigest)
    expect(oldPage.status).toBe(409)
    expect(apiErrorSchema.parse(await oldPage.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
    expect(state()).toEqual(before)
    expect(await readLatest()).toEqual(refreshed)
    const signed = await signNote(refreshed.payloadDigest, latest)
    expect(signed.status).toBe(200)
    const afterNote = signClinicalChangesetResponseSchema.parse(await signed.json()).data.changeset
    const diagnosisSelection = {
      ...selection, expectedRev: afterNote.rev,
      selectedGroupIds: [cs.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId],
    }
    const diagnosisPreview = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST', headers: previewHeaders(doctorCookie), body: JSON.stringify({ input: diagnosisSelection }),
      },
    )).json())
    const composition = Object.keys(diagnosisPreview.expectedVersions).find(ref => ref.startsWith('Composition/'))!
    const service = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    service.setTestHooks?.({
      onAfterFreeze: async () => {
        const revision = await runtime.app.request(
          `/api/his/v1/clinical-documents/${composition.slice('Composition/'.length)}/actions/revise`, {
            method: 'POST', headers: commandHeaders(doctorCookie),
            body: JSON.stringify({
              expectedVersions: diagnosisPreview.expectedVersions,
              input: {
                reason: '冻结后并发修订',
                document: {
                  chiefComplaint: '发热两天', historyOfPresentIllness: '发热伴咽痛两天。',
                  priorMedicalHistory: '既往体健。', allergyHistory: '奥司他韦过敏。',
                  physicalExamination: '咽部充血。', assessment: '流感。', disposition: '对症处理。', followUp: '不适随诊。',
                },
              },
            }),
          },
        )
        expect(revision.status, await revision.clone().text()).toBe(200)
        clinicalDocumentRevisionResponseSchema.parse(await revision.json())
      },
    })
    const result = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { ...diagnosisSelection, previewDigest: diagnosisPreview.payloadDigest } }),
    })
    service.setTestHooks?.(undefined)
    expect(result.status).toBe(409)
    expect(apiErrorSchema.parse(await result.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')
    expect(tableRowCount(runtime, 'diagnosis_confirmation')).toBe(before.counts.diagnosis_confirmation)
  })

  async function preparePartialSubject(medication: boolean) {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started, encounterVersion } = await createCompletionReadyConsultation(runtime, TEST_PASSWORD, { medication, diagnosisCatalogItemId: 'diagnosis-influenza' })
    const session = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(runtime, adminCookie, session.actor.practitionerRoleId!, [
      'clinical-changeset.read', 'clinical-changeset.propose',
    ])
    const subject = { subjectKind: 'outpatient', subjectId: started.caseId }
    const post = async (name: string, input: Record<string, unknown>, headers: Record<string, string> = commandHeaders(doctorCookie)) =>
      runtime.app.request(`/api/his/v1/clinical-changesets/actions/${name}`, {
        method: 'POST', headers, body: JSON.stringify({ input: { ...subject, ...input } }),
      })
    const read = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    const propose = (expectedRev: number, proposals: unknown[]) => post('propose', {
      expectedRev, turnId: 'turn-follow-up', proposals,
    }, { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(), origin: ORIGIN })
    return { runtime, started, doctorCookie, adminCookie, encounterVersion, post, read, propose }
  }

  it('部分签批后处方行字段须核对再采纳，已签检验移除建议可逐条拒绝且不重发原行', async () => {
    const { post, read, propose, runtime, started, doctorCookie } = await preparePartialSubject(false)
    const rx = { groupKind: 'prescription-sheet' }
    const lab = { groupKind: 'investigation-batch', investigationKind: 'laboratory' }
    const medication = {
      catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5,
    }
    const edit = await post('edit', {
      expectedRev: 0,
      edits: [
        { ...rx, operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: medication }] },
        { ...lab, operations: [{ kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'lab-1', value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' } }] },
      ],
    })
    const edited = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const proposal = await propose(edited.rev, [
      { ...rx, entries: [{ draftId: 'dose', fieldPath: 'prescription.items[rx-1].doseText', operation: 'set', value: '30 mg' }] },
      { ...lab, entries: [{ draftId: 'remove', fieldPath: 'investigation.items', operation: 'list-remove', rowId: 'lab-1' }] },
    ])
    expect(proposal.status, await proposal.clone().text()).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposal.json()).data.changeset
    const selection = { expectedRev: proposed.rev, selectedGroupIds: proposed.groups.map(g => g.groupId) }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (
      await post('preview-sign', selection, previewHeaders(doctorCookie))
    ).json())
    expect(preview.canSign, JSON.stringify(preview.groups)).toBe(true)
    const sign = await post('sign', { ...selection, previewDigest: preview.payloadDigest })
    expect(sign.status, await sign.clone().text()).toBe(200)
    expect(signClinicalChangesetResponseSchema.parse(await sign.json()).data.outcome).toBe('committed')
    const after = await read()
    const successors = after.groups.filter(g => g.status === 'draft')
    expect(successors.map(g => g.payload)).toEqual([{}, {}])
    expect(successors.flatMap(g => g.agentDrafts.map(d => d.stale))).toEqual([true, true])
    const adopt = (draftId: string, confirmStale: boolean) => post('adopt', { expectedRev: after.rev, scope: 'entry', draftId, confirmStale })
    const blocked = await adopt('dose', false)
    expect(blocked.status).toBe(409)
    expect(apiErrorSchema.parse(await blocked.json()).error.code).toBe('CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED')
    const remove = await adopt('remove', true)
    expect(remove.status).toBe(409)
    expect(apiErrorSchema.parse(await remove.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')
    const dose = await adopt('dose', true)
    expect(dose.status, await dose.clone().text()).toBe(200)
    const adopted = adoptClinicalChangesetResponseSchema.parse(await dose.json()).data.changeset
    expect(adopted.groups.find(g => g.status === 'draft' && g.groupKind === rx.groupKind)?.payload)
      .toEqual({ items: [{ ...medication, rowId: 'rx-1', doseText: '30 mg' }] })
    const dismiss = await post('dismiss', { expectedRev: adopted.rev, mode: 'entries', draftIds: ['remove'] })
    expect(dismissClinicalChangesetResponseSchema.parse(await dismiss.json()).data.dismissedDraftIds).toEqual(['remove'])
    expect((await read()).groups.filter(g => g.status === 'committed')).toEqual(after.groups.filter(g => g.status === 'committed'))
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } },
    )).json())
    expect(detail.medicationConclusion?.prescriptions?.[0]?.items).toMatchObject([{ doseText: '75 mg' }])
    expect(detail.laboratoryRequests?.requests).toHaveLength(1)
  })

  async function preparePartialNote() {
    const { runtime, started, doctorCookie, adminCookie, encounterVersion, post, read, propose } = await preparePartialSubject(true)
    const fieldPath = 'clinicalNote.followUp'
    const edit = await post('edit', {
      expectedRev: 0,
      edits: [{ groupKind: 'clinical-note', action: 'patch', operations: [{ kind: 'set', fieldPath, value: '一周后复诊' }] }],
    })
    const edited = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const draftId = 'draft-locked-follow-up'
    const proposal = await propose(edited.rev, [
      { groupKind: 'clinical-note', entries: [{ draftId, fieldPath, operation: 'set', value: '一周后复诊，症状加重及时就诊。' }] },
    ])
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposal.json()).data.changeset
    const ingestReport = async () => {
      const report = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
        method: 'POST', headers: commandHeaders(adminCookie),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source', sourceSystem: 'ext-lis-partner', fillerReportNo: 'EXT-892',
          category: 'laboratory', reportStatus: 'final', issuedAt: '2026-08-24T10:00:00+08:00',
          patientId: started.patientId, conclusionText: 'CRP 升高',
          observations: [{ code: '1988-5', display: 'C-reactive protein', status: 'final', valueQuantity: { value: 42.5, unit: 'mg/L' } }],
        }),
      })
      expect(report.status).toBe(200)
      expect(ingestExternalReportResponseSchema.parse(await report.json()).data.outcome).toBe('created')
    }
    const groupId = proposed.groups.find(group => group.groupKind === 'clinical-note')!.groupId
    const signNote = async () => {
      const before = await read()
      const selection = { expectedRev: before.rev, selectedGroupIds: [groupId] }
      const preview = previewClinicalChangesetSignResponseSchema.parse(await (
        await post('preview-sign', selection, previewHeaders(doctorCookie))
      ).json())
      expect(preview.canSign).toBe(true)
      expect(preview.unadoptedAgentDraftCount).toBe(1)
      const sign = await post('sign', { ...selection, previewDigest: preview.payloadDigest })
      const signed = signClinicalChangesetResponseSchema.parse(await sign.json()).data
      return { before, signed, after: await read() }
    }
    const signAndCheckSuccessor = async () => {
      const { before, signed, after } = await signNote()
      expect(signed.outcome).toBe('committed')
      const successor = after.groups.find(g => g.status === 'draft')!
      expect(successor.lockedFieldPaths).toContain(fieldPath)
      expect(successor.agentDrafts).toEqual(before.groups[0]!.agentDrafts)
      return { after, successor }
    }
    const checkHistory = async (after: typeof proposed) => {
      const final = await read()
      expect(final.groups.flatMap(g => g.agentDrafts)).toEqual([])
      expect(final.groups.find(g => g.groupId === groupId)).toEqual(after.groups.find(g => g.groupId === groupId))
    }
    const checkStale = async (expectedRev: number) => {
      const stale = await post('adopt', { expectedRev, scope: 'entry', draftId })
      expect(stale.status).toBe(409)
      expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED')
    }
    return { runtime, started, encounterVersion, doctorCookie, read, post, draftId, groupId, signNote, signAndCheckSuccessor, ingestReport, checkHistory, checkStale }
  }

  it('部分签批后继组插入失败回滚，失败期间报告更新后原键重试仍须确认过期建议', async () => {
    const { runtime, started, doctorCookie, post, draftId, groupId, signNote, ingestReport, checkStale } = await preparePartialNote()
    runtime.database.driver.exec(`
      CREATE TEMP TRIGGER fail_successor AFTER INSERT ON clinical_changeset_group
      WHEN NEW.status = 'draft' BEGIN SELECT RAISE(ABORT, 'injected successor failure'); END
    `)
    const { before, signed, after } = await signNote()
    expect(signed.outcome).toBe('partial-attention-required')
    expect(after.groups).toMatchObject([{ groupId, status: 'failed', agentDrafts: before.groups[0]!.agentDrafts }])
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } },
    )).json())
    expect(detail.clinicalDocument?.signed).toHaveLength(1)
    runtime.database.driver.exec('DROP TRIGGER fail_successor')
    await ingestReport()
    const retry = await post('recover', { action: 'retry-original-key', groupId, expectedGroupStatus: 'failed' })
    expect(retry.status, await retry.clone().text()).toBe(200)
    const recovered = recoverClinicalChangesetResponseSchema.parse(await retry.json()).data
    expect(recovered.group.status).toBe('committed')
    expect(recovered.changeset.groups.flatMap(g => g.agentDrafts)).toMatchObject([{ draftId, stale: true }])
    await checkStale(recovered.changeset.rev)
  })

  it('部分签批后保留锁定建议并支持拒绝', async () => {
    const { post, draftId, ingestReport, signAndCheckSuccessor, checkStale, checkHistory } = await preparePartialNote()
    await ingestReport()
    const { after, successor } = await signAndCheckSuccessor()
    expect(successor.agentDrafts).toMatchObject([{ draftId, kind: 'suggestion', stale: true }])
    await checkStale(after.rev)
    const dismiss = await post('dismiss', { expectedRev: after.rev, mode: 'entries', draftIds: [draftId] })
    expect(dismissClinicalChangesetResponseSchema.parse(await dismiss.json()).data.dismissedDraftIds).toEqual([draftId])
    await checkHistory(after)
  })

  it('部分签批后保留锁定建议并支持完诊', async () => {
    const { runtime, started, doctorCookie, encounterVersion, read, draftId, signAndCheckSuccessor, checkHistory } = await preparePartialNote()
    const { after, successor } = await signAndCheckSuccessor()
    expect(successor.agentDrafts).toMatchObject([{ draftId, kind: 'suggestion', stale: false }])
    const complete = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/complete`, {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion }, input: {} }),
    })
    expect(complete.status, await complete.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await complete.json())
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const ids = new AuditQuery(runtime.database).listAuditIdsByOperation(scope, 'clinical-changeset.draft-auto-discarded')
    expect(ids).toHaveLength(1)
    expect(fhirResourceSchema.parse(runtime.fhir.read(scope, 'AuditEvent', ids[0]!))).toMatchObject({
      entity: expect.arrayContaining([expect.objectContaining({
        detail: expect.arrayContaining([{ type: { text: 'discardedDraftIds' }, valueString: draftId }]),
      })]),
    })
    expect((await read()).groups.find(g => g.groupId === successor.groupId)?.status).toBe('discarded')
    await checkHistory(after)
  })

  it('blocks encounter completion when adopted unsigned changeset content exists and auto-discards unadopted drafts while closing changeset on completion', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const ready = await createCompletionReadyConsultation(runtime, TEST_PASSWORD, {
      medication: true,
    })
    const doctorCookie = ready.doctorCookie
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 1. 病例已满足七项基础条件，但医生在待签批变更中写入了已采纳但未签批的病历修订内容
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: ready.started.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{
              kind: 'set',
              fieldPath: 'clinicalNote.followUp',
              value: '已采纳但尚未签批的新随访建议',
            }],
          }],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const csWithAdopted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const unsignedNoteGroup = csWithAdopted.groups.find(g => g.groupKind === 'clinical-note')!

    // 完诊预览列出 no-unsigned-adopted-changeset 为 incomplete
    const blockedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(blockedPreview.canComplete).toBe(false)
    expect(blockedPreview.items).toContainEqual(expect.objectContaining({
      code: 'no-unsigned-adopted-changeset',
      status: 'incomplete',
    }))

    // 调用完诊返回 409 ENCOUNTER_COMPLETION_BLOCKED 并列出稳定编码 no-unsigned-adopted-changeset
    const blockedCompleteRes = await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${ready.started.encounterId}`]: ready.encounterVersion },
          input: {},
        }),
      },
    )
    expect(blockedCompleteRes.status).toBe(409)
    const blockedError = apiErrorSchema.parse(await blockedCompleteRes.json()).error
    expect(blockedError.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
    expect(blockedError.message).toContain('no-unsigned-adopted-changeset')
    expect(blockedError.details).toMatchObject({
      blockedConditions: expect.arrayContaining(['no-unsigned-adopted-changeset']),
    })

    // 2. 医生丢弃该已采纳未签批组，且智能体提出一条未采纳草稿（仅未采纳草稿不阻断完诊）
    const discardRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: ready.started.caseId,
          expectedRev: csWithAdopted.rev,
          edits: [{
            groupId: unsignedNoteGroup.groupId,
            groupKind: 'clinical-note',
            action: 'discard-group',
          }],
        },
      }),
    })
    expect(discardRes.status).toBe(200)
    const afterDiscard = editClinicalChangesetResponseSchema.parse(await discardRes.json()).data.changeset

    const proposeUnadoptedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: ready.started.caseId,
          expectedRev: afterDiscard.rev,
          turnId: 'turn-unadopted-before-complete',
          proposals: [{
            groupKind: 'diagnosis-set',
            entries: [{
              draftId: 'draft-unadopted-before-complete',
              fieldPath: 'diagnosis.items',
              operation: 'list-add',
              rowId: 'dx-unadopted',
              value: { catalogItemId: 'diagnosis-influenza', role: 'secondary' },
            }],
          }],
        },
      }),
    })
    expect(proposeUnadoptedRes.status).toBe(200)

    // 完诊预览恢复为 canComplete === true
    const readyPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(readyPreview.canComplete).toBe(true)
    expect(readyPreview.items).toContainEqual(expect.objectContaining({
      code: 'no-unsigned-adopted-changeset',
      status: 'complete',
    }))

    // 3. 完诊通过：同事务自动丢弃未采纳智能体草稿（写审计）并关闭变更（encounter-completed）
    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${ready.started.encounterId}`]: ready.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeRes.status).toBe(200)
    encounterCompletionResponseSchema.parse(await completeRes.json())

    const closedRow = runtime.database.driver.prepare(`
      SELECT status, closed_reason, closed_at
      FROM clinical_changeset
      WHERE changeset_id = ?
    `).get(csWithAdopted.changesetId) as {
      readonly status: string
      readonly closed_reason: string | null
      readonly closed_at: string | null
    }
    expect(closedRow.status).toBe('closed')
    expect(closedRow.closed_reason).toBe('encounter-completed')
    expect(closedRow.closed_at).not.toBeNull()

    const draftGroupsAfterClose = runtime.database.driver.prepare(`
      SELECT status, agent_draft_json
      FROM clinical_changeset_group
      WHERE changeset_id = ? AND group_kind = 'diagnosis-set'
    `).all(csWithAdopted.changesetId) as Array<{ readonly status: string; readonly agent_draft_json: string }>
    expect(draftGroupsAfterClose.every(g => g.status === 'discarded' && g.agent_draft_json === '[]')).toBe(true)

    const audits = new AuditQuery(runtime.database).list({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    })
    expect(audits.some(a => a.operation === 'clinical-changeset.draft-auto-discarded' && a.outcome === 'success')).toBe(true)
    expect(audits.some(a => a.operation === 'clinical-changeset.closed' && a.outcome === 'success')).toBe(true)

    // 读取已关闭病例的未关闭变更返回 null
    const readAfterClose = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${ready.started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(readAfterClose.changeset).toMatchObject({ status: 'closed', closedReason: 'encounter-completed' })
  })

  it('keeps encounter completion as a no-op when clinical-proposal module is disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-disabled-proposal-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const runtimeAssemblyPath = join(directory, 'runtime-assembly.json')
    new RuntimeAssemblyStore({ filePath: runtimeAssemblyPath }).write(createDefaultRuntimeAssemblyProfile({
      preset: 'full-hospital', enabledModules: DEFAULT_ENABLED_MODULE_IDS.filter(id => id !== 'clinical-proposal'),
    }))
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-6a-disabled-auth-secret-with-at-least-32-chars',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-w3-6a-disabled-cursor-secret-with-at-least-32-chars',
      databasePath: ':memory:',
      dataGovernance: { runtimeDataDir: directory, runtimeAssemblyPath, syncOnBoot: false },
      demoPassword: TEST_PASSWORD,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(async () => { await runtime.close() })

    expect(runtime.moduleHost.bootedModules).not.toContain('clinical-proposal')
    const ready = await createCompletionReadyConsultation(runtime, TEST_PASSWORD, {
      medication: true,
    })
    const preview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/completion`,
      { headers: { cookie: ready.doctorCookie } },
    )).json())
    expect(preview.items).toHaveLength(7)
    expect(preview.canComplete).toBe(true)

    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${ready.started.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(ready.doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${ready.started.encounterId}`]: ready.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeRes.status).toBe(200)
  })

  it('rejects clinical-note signing when another tab revises the signed document between preview and sign', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    // 先通过待签批变更签署初版病历，建立已签署 Composition 基线
    const firstEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [{ groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() }],
        },
      }),
    })
    expect(firstEditRes.status).toBe(200)
    const firstCs = editClinicalChangesetResponseSchema.parse(await firstEditRes.json()).data.changeset
    const firstNoteId = firstCs.groups[0]!.groupId

    const firstPrev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: firstCs.rev,
            selectedGroupIds: [firstNoteId],
          },
        }),
      },
    )).json())
    expect(firstPrev.canSign).toBe(true)

    const firstSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: firstCs.rev,
          selectedGroupIds: [firstNoteId],
          previewDigest: firstPrev.payloadDigest,
        },
      }),
    })
    expect(firstSignRes.status).toBe(200)
    const firstSigned = signClinicalChangesetResponseSchema.parse(await firstSignRes.json()).data
    expect(firstSigned.outcome).toBe('committed')

    // 再起草新一轮病历修改并完成预演（预演锁定的是第一版 Composition）
    const secondEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: firstSigned.changeset.rev,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '来自待签批变更的随访计划' }],
          }],
        },
      }),
    })
    expect(secondEditRes.status).toBe(200)
    const secondCs = editClinicalChangesetResponseSchema.parse(await secondEditRes.json()).data.changeset
    const secondNoteId = secondCs.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!.groupId

    const secondPrev = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: secondCs.rev,
            selectedGroupIds: [secondNoteId],
          },
        }),
      },
    )).json())
    expect(secondPrev.canSign).toBe(true)
    const compositionBaseline = Object.entries(secondPrev.expectedVersions).find(([ref]) => ref.startsWith('Composition/'))
    expect(compositionBaseline).toBeDefined()
    const [firstCompositionRef, firstCompositionVersion] = compositionBaseline!
    const firstCompositionId = firstCompositionRef.slice('Composition/'.length)

    // 另一标签页在预演与签批之间直接修订签署了新版本病历（生成新 Composition，且不改变 Encounter 版本）
    const concurrentReviseRes = await runtime.app.request(
      `/api/his/v1/clinical-documents/${firstCompositionId}/actions/revise`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${firstCompositionId}`]: firstCompositionVersion,
            [`Encounter/${started.encounterId}`]: secondPrev.expectedVersions[`Encounter/${started.encounterId}`],
          },
          input: {
            reason: '另一标签页并发修订病历',
            document: {
              chiefComplaint: '咽痛伴发热 2 天',
              historyOfPresentIllness: '受凉后出现咽痛伴低热，无呼吸困难。',
              priorMedicalHistory: '否认高血压、糖尿病史。',
              allergyHistory: '否认药物过敏史。',
              physicalExamination: '咽部充血，双肺呼吸音清。',
              assessment: '并发修订：仍考虑急性上呼吸道感染。',
              disposition: '对症支持并观察。',
              followUp: '另一标签页已更新随访说明',
            },
          },
        }),
      },
    )
    expect(concurrentReviseRes.status, await concurrentReviseRes.clone().text()).toBe(200)

    // 使用过期基线发起签批必须以 409 EXPECTED_VERSION_CONFLICT 拒绝，禁止静默覆盖并发修订内容
    const staleSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: secondCs.rev,
          selectedGroupIds: [secondNoteId],
          previewDigest: secondPrev.payloadDigest,
        },
      }),
    })
    expect(staleSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleSignRes.json())).toMatchObject({
      error: { code: 'EXPECTED_VERSION_CONFLICT' },
    })

    // 确认并发修订的病历内容未被静默覆盖
    const detailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(detailRes.status).toBe(200)
    const detailText = await detailRes.text()
    expect(detailText).toContain('另一标签页已更新随访说明')
    expect(detailText).not.toContain('来自待签批变更的随访计划')
  })

  it('replays committed sign and recover receipts after care-team transfer revokes write access', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const peerDoctor = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'organization-clinmesh',
      displayName: '接班重放验证医生',
      email: `replay-peer-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
    })

    // 1. 医生甲提交病历签批并保留原始幂等键；再准备一个失败组并完成 return-to-draft 恢复，保留恢复幂等键
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-replay-1',
                value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
              }],
            },
          ],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = cs.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const dxId = cs.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId

    const prev1 = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            selectedGroupIds: [noteId],
          },
        }),
      },
    )).json())
    const signKey = randomUUID()
    const signBody = JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: started.caseId,
        expectedRev: cs.rev,
        selectedGroupIds: [noteId],
        previewDigest: prev1.payloadDigest,
      },
    })
    const signRes1 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, signKey),
      body: signBody,
    })
    expect(signRes1.status).toBe(200)
    const signEnvelope1 = signClinicalChangesetResponseSchema.parse(await signRes1.json())
    const signData1 = signEnvelope1.data
    expect(signData1.outcome).toBe('committed')

    // 制造诊断组失败并由医生甲用 return-to-draft 恢复，留存恢复幂等键
    const prev2 = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: signData1.changeset.rev,
            selectedGroupIds: [dxId],
          },
        }),
      },
    )).json())
    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposalService.setTestHooks?.({
      onBeforeGroupCommit: ({ groupKind }) => {
        if (groupKind === 'diagnosis-set') throw new Error('Injected failure for post-transfer recover replay')
      },
    })
    const failSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: signData1.changeset.rev,
          selectedGroupIds: [dxId],
          previewDigest: prev2.payloadDigest,
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(failSignRes.status).toBe(200)

    const recoverKey = randomUUID()
    const recoverBody = JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: started.caseId,
        groupId: dxId,
        expectedGroupStatus: 'failed',
        action: 'return-to-draft',
      },
    })
    const recoverRes1 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, recoverKey),
      body: recoverBody,
    })
    expect(recoverRes1.status, await recoverRes1.clone().text()).toBe(200)
    const recoverJson1 = await recoverRes1.json() as { auditId: string; data: { outcome: string } }
    expect(recoverJson1.data.outcome).toBe('returned-to-draft')

    // 2. 将门诊病例转交给同科室接班医生，使原医生变为 handed-off-readonly
    const careTeamBody = listCareTeamAssignmentsResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const activeAssignment = careTeamBody.assignments.find(item => item.status === 'active')!
    const transfer = () => runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedAssignmentId: activeAssignment.assignmentId,
          targetPractitionerRoleId: peerDoctor.practitionerRoleId,
          reason: '交班给接班医生后验证已提交回执重放',
        },
      }),
    })
    proposalService.setTestHooks?.({ onPreviewEnterWorkspaceLock: async () => {
      const transferRes = await transfer()
      expect(transferRes.status, await transferRes.clone().text()).toBe(200)
    } })
    const queued = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: previewHeaders(doctorCookie),
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: cs.rev, selectedGroupIds: [dxId],
      } }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(queued.status, await queued.clone().text()).toBe(403)

    // 3. 原医生使用已提交的 sign / recover 幂等键重试仍能取回既有回执，而非返回 403
    const signReplayRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, signKey),
      body: signBody,
    })
    expect(signReplayRes.status, await signReplayRes.clone().text()).toBe(200)
    const signReplay = signClinicalChangesetResponseSchema.parse(await signReplayRes.json())
    expect(signReplay.auditId).toBe(signEnvelope1.auditId)
    expect(signReplay.data.runId).toBe(signData1.runId)

    const recoverReplayRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, recoverKey),
      body: recoverBody,
    })
    expect(recoverReplayRes.status, await recoverReplayRes.clone().text()).toBe(200)
    const recoverReplay = await recoverReplayRes.json() as { auditId: string; data: { outcome: string } }
    expect(recoverReplay.auditId).toBe(recoverJson1.auditId)
    expect(recoverReplay.data.outcome).toBe('returned-to-draft')
  })

  it('read-only auditRead traffic between preview and freeze does not advance mainWriteStamp or cause spurious CHANGESET_PREVIEW_STALE', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [{ groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() }],
        },
      }),
    })
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteGroupId = cs.groups[0]!.groupId

    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [noteGroupId],
        },
      }),
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    const stampAfterPreview = runtime.database.mainWriteStamp()
    const auditBeforeReads = tableRowCount(runtime, 'audit_log')

    const triggerAuditedReads = async () => {
      const readChangesetRes = await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
        { headers: { cookie: doctorCookie } },
      )
      expect(readChangesetRes.status, await readChangesetRes.clone().text()).toBe(200)
      const listProposalsRes = await runtime.app.request(
        `/api/his/v1/agent-actions/proposals?patientId=${started.patientId}&status=pending`,
        { headers: { cookie: doctorCookie } },
      )
      expect(listProposalsRes.status, await listProposalsRes.clone().text()).toBe(200)
    }

    await triggerAuditedReads()
    expect(tableRowCount(runtime, 'audit_log')).toBeGreaterThan(auditBeforeReads)
    expect(runtime.database.mainWriteStamp()).toBe(stampAfterPreview)

    const proposalService = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let replayedGroups = 0
    proposalService.setTestHooks?.({
      onPreviewGroupStart: () => { replayedGroups += 1 },
      onBeforeFreeze: async () => { await triggerAuditedReads() },
    })
    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [noteGroupId],
          previewDigest: preview.payloadDigest,
          expectedVersions: preview.expectedVersions,
        },
      }),
    })
    proposalService.setTestHooks?.(undefined)
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    expect(replayedGroups).toBe(0)
    expect(signClinicalChangesetResponseSchema.parse(await signRes.json()).data.groups.map(group => group.status)).toEqual(['committed'])
  })

  it('aligns outpatient ClinicalChangeset preview-sign with tiered diagnosis prerequisites for prescription-sheet vs medication-conclusion', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)

    // 1. Sign clinical-note and provisional R05 diagnosis-set via changeset
    const initialEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: {
                  catalogItemId: 'diagnosis-cough',
                  role: 'primary',
                  verificationStatus: 'provisional',
                },
              }],
            },
          ],
        },
      }),
    })
    expect(initialEditRes.status, await initialEditRes.clone().text()).toBe(200)
    const initialCs = editClinicalChangesetResponseSchema.parse(await initialEditRes.json()).data.changeset
    const initialIds = initialCs.groups.map(group => group.groupId)
    const initialPreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: initialCs.rev,
          selectedGroupIds: initialIds,
        },
      }),
    })
    expect(initialPreviewRes.status, await initialPreviewRes.clone().text()).toBe(200)
    const initialPreview = previewClinicalChangesetSignResponseSchema.parse(await initialPreviewRes.json())
    expect(initialPreview.canSign).toBe(true)
    const initialSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: initialCs.rev,
          selectedGroupIds: initialIds,
          previewDigest: initialPreview.payloadDigest,
          expectedVersions: initialPreview.expectedVersions,
        },
      }),
    })
    expect(initialSignRes.status, await initialSignRes.clone().text()).toBe(200)
    signClinicalChangesetResponseSchema.parse(await initialSignRes.json())
    const afterInitialSignCs = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!

    // 2. Stage prescription-sheet on top of provisional primary diagnosis -> preview-sign must hard-block with DIAGNOSIS_UNCONFIRMED
    const stageRxEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: afterInitialSignCs.rev,
          edits: [
            {
              groupKind: 'prescription-sheet',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'prescription.items',
                rowId: 'rx-1',
                value: {
                  catalogItemId: 'medication-acetaminophen',
                  courseDays: 3,
                  doseText: '0.5 g',
                  frequencyCode: 'PRN',
                  quantity: 6,
                  routeCode: 'PO',
                },
              }],
            },
          ],
        },
      }),
    })
    expect(stageRxEditRes.status, await stageRxEditRes.clone().text()).toBe(200)
    const stagedRxCs = editClinicalChangesetResponseSchema.parse(await stageRxEditRes.json()).data.changeset
    const rxGroupId = stagedRxCs.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!.groupId

    const rxPreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: stagedRxCs.rev,
          selectedGroupIds: [rxGroupId],
        },
      }),
    })
    expect(rxPreviewRes.status, await rxPreviewRes.clone().text()).toBe(200)
    const rxPreview = previewClinicalChangesetSignResponseSchema.parse(await rxPreviewRes.json())
    expect(rxPreview.canSign).toBe(false)
    expect(rxPreview.groups[0]?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DIAGNOSIS_UNCONFIRMED', severity: 'hard-block' }),
    ]))

    // 3. Switch to medication-conclusion (no-medication) -> preview-sign and sign succeed with provisional primary diagnosis
    const stageNoMedEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: stagedRxCs.rev,
          edits: [
            {
              groupKind: 'medication-conclusion',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
                { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '轻症观察，暂不用药' },
              ],
            },
          ],
        },
      }),
    })
    expect(stageNoMedEditRes.status, await stageNoMedEditRes.clone().text()).toBe(200)
    const stagedNoMedCs = editClinicalChangesetResponseSchema.parse(await stageNoMedEditRes.json()).data.changeset
    const noMedGroupId = stagedNoMedCs.groups.find(group => group.groupKind === 'medication-conclusion' && group.status === 'draft')!.groupId

    const noMedPreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: stagedNoMedCs.rev,
          selectedGroupIds: [noMedGroupId],
        },
      }),
    })
    expect(noMedPreviewRes.status, await noMedPreviewRes.clone().text()).toBe(200)
    const noMedPreview = previewClinicalChangesetSignResponseSchema.parse(await noMedPreviewRes.json())
    expect(noMedPreview.canSign).toBe(true)
    const noMedSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: stagedNoMedCs.rev,
          selectedGroupIds: [noMedGroupId],
          previewDigest: noMedPreview.payloadDigest,
          expectedVersions: noMedPreview.expectedVersions,
        },
      }),
    })
    expect(noMedSignRes.status, await noMedSignRes.clone().text()).toBe(200)
    expect(signClinicalChangesetResponseSchema.parse(await noMedSignRes.json()).data.groups.map(group => group.status)).toEqual(['committed'])
  })
})
