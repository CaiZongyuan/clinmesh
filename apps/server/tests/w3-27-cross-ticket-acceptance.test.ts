import { randomUUID } from 'node:crypto'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  adoptClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientFullCatalogSchema,
  inpatientFullClinicalSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import { ambientSessionSchema } from '@clinmesh/contracts/voice'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AuditQuery, DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { AmbientRepository } from '../src/modules/voice/infra/ambient-repository.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  signIn,
  startSyntheticPatientConsultation,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'ClinMesh-W3-27-Synthetic-Password-Aa1!'

async function createAcceptanceRuntime(cleanups: Array<() => Promise<void>>): Promise<TestRuntime> {
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'test-w3-27-auth-secret-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-consultation-model',
    cursorSecret: 'test-w3-27-cursor-secret-with-at-least-32-chars',
    databasePath: ':memory:',
    demoPassword: TEST_PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    investigationModel: 'fake-investigation-model',
    migrationMode: 'apply',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
  })
  cleanups.push(() => runtime.close())
  return runtime
}

function previewHeaders(cookie: string): HeadersInit {
  return {
    cookie,
    origin: ORIGIN,
    'content-type': 'application/json',
  }
}

async function mintProposeAgent(
  runtime: TestRuntime,
  adminCookie: string,
  practitionerRoleId: string,
  name: string,
): Promise<{ readonly actorId: string; readonly token: string }> {
  const adminHeaders = new Headers(commandHeaders(adminCookie))
  adminHeaders.set('x-clinmesh-practitioner-role', 'practitioner-role-administrator')
  const client = await runtime.identity.createAgentClient(adminHeaders, { name }, randomUUID())
  const grant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: ['clinical-changeset.propose', 'clinical-changeset.read'],
      practitionerRoleId,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return { actorId: client.actorId, token: grant.token }
}

describe('Preview W3-27｜跨票联合验收（三源共存审计与双窗口同修订预演漂移）', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup()
    }
  })

  it('AC2：医生手写、普通智能体建议与听写/口述查体建议共存部分采纳，刷新重读结转剩余草稿，事实核验、审计与 FHIR Provenance 仅关联实际采纳项', async () => {
    const runtime = await createAcceptanceRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    )
    const roleId = doctorSession.actor.practitionerRoleId!
    // 启动门诊听写会话并写入普通听写句段（seq=1）与口述查体句段（seq=0, examLane=true）
    const startAmbRes = await runtime.app.request('/api/his/v1/voice/ambient-scribe/start', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { caseId: started.caseId, revision: 0 } }),
    })
    expect(startAmbRes.status, await startAmbRes.clone().text()).toBe(200)
    const { sessionId } = z.object({ data: ambientSessionSchema }).parse(await startAmbRes.json()).data
    const streamId = randomUUID()
    const ambRepo = new AmbientRepository(runtime.database.driver)
    const examQuote = '双肺呼吸音清，未闻及干湿性啰音'
    const hpiQuote = '近三天活动后胸闷伴气短，休息后可缓解'
    ambRepo.saveSegment(['workspace-demo', 'epoch-1', sessionId], streamId, {
      id: '0', finalized: true, text: examQuote, timing: { status: 'known', startMs: 0, endMs: 1200 },
    }, true, '2026-08-24T01:00:00.000Z')
    ambRepo.saveSegment(['workspace-demo', 'epoch-1', sessionId], streamId, {
      id: '1', finalized: true, text: hpiQuote, timing: { status: 'known', startMs: 1300, endMs: 2800 },
    }, false, '2026-08-24T01:00:01.300Z')

    // 4 个独立提出者：Agent A（普通将采纳）、Agent B（普通不采纳）、Agent C（听写将采纳）、Agent D（口述查体首次不采纳、修订时采纳）
    const agentA = await mintProposeAgent(runtime, adminCookie, roleId, 'W3-27-Normal-Adopted')
    const agentB = await mintProposeAgent(runtime, adminCookie, roleId, 'W3-27-Normal-Unadopted')
    const agentC = await mintProposeAgent(runtime, adminCookie, roleId, 'W3-27-Ambient-Adopted')
    const agentD = await mintProposeAgent(runtime, adminCookie, roleId, 'W3-27-Exam-Unadopted')

    // 1. 医生先手写主诉、评估与诊疗计划
    const handEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [{
            groupId: 'note-g1',
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [
              { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '医生手写主诉：间断胸闷 3 天。' },
              { kind: 'set', fieldPath: 'clinicalNote.allergyHistory', value: '否认药物及食物过敏史。' },
              { kind: 'set', fieldPath: 'clinicalNote.menstrualHistory', value: '月经规律，末次月经正常。' },
              { kind: 'set', fieldPath: 'clinicalNote.obstetricHistory', value: 'G1P1，足月顺产。' },
              { kind: 'set', fieldPath: 'clinicalNote.physicalExamination', value: 'T 36.5 °C，P 80 次/分，BP 132/84 mmHg。' },
              { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '医生手写评估：待排除劳力性心绞痛。' },
              { kind: 'set', fieldPath: 'clinicalNote.disposition', value: '医生手写计划：完善心电图及心肌酶检查。' },
              { kind: 'set', fieldPath: 'clinicalNote.followUp', value: '若胸痛加重随时急诊复诊。' },
            ],
          }],
        },
      }),
    })
    expect(handEditRes.status, await handEditRes.clone().text()).toBe(200)
    let cs = editClinicalChangesetResponseSchema.parse(await handEditRes.json()).data.changeset

    async function proposeAs(token: string, entries: unknown[]) {
      const res = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            turnId: randomUUID(),
            proposals: [{ groupId: 'note-g1', groupKind: 'clinical-note', entries }],
          },
        }),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      cs = proposeClinicalChangesetResponseSchema.parse(await res.json()).data.changeset
    }

    // 2. 四位提出者向同一 clinical-note 组提出普通建议与听写建议
    await proposeAs(agentA.token, [{
      draftId: 'draft-normal-past-adopted',
      fieldPath: 'clinicalNote.pastHistory',
      operation: 'set',
      value: '高血压病史 5 年，规律服药。',
    }])
    await proposeAs(agentB.token, [{
      draftId: 'draft-normal-family-unadopted',
      fieldPath: 'clinicalNote.familyHistory',
      operation: 'set',
      value: '未采纳普通建议：父亲有冠心病史。',
    }])
    await proposeAs(agentC.token, [{
      draftId: 'draft-ambient-hpi-adopted',
      fieldPath: 'clinicalNote.presentIllness',
      operation: 'set',
      value: hpiQuote,
      ambientSource: { sessionId, streamId, seq: 1, startMs: 1300, endMs: 2800 },
    }])
    await proposeAs(agentD.token, [{
      draftId: 'draft-ambient-exam-unadopted',
      fieldPath: 'clinicalNote.physicalExamination',
      operation: 'set',
      value: examQuote,
      ambientSource: { sessionId, streamId, seq: 0, startMs: 0, endMs: 1200 },
    }])

    // 3. 部分采纳：逐条采纳 Agent A 的普通建议与 Agent C 的普通听写建议，保留 Agent B 与 Agent D 未采纳
    for (const draftId of ['draft-normal-past-adopted', 'draft-ambient-hpi-adopted']) {
      const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: started.caseId,
            expectedRev: cs.rev,
            scope: 'entry',
            groupId: 'note-g1',
            draftId,
          },
        }),
      })
      expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
      cs = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data.changeset
    }

    // 4. 预演并签批 clinical-note
    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: ['note-g1'],
        },
      }),
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    expect(preview.canSign, JSON.stringify(preview.groups)).toBe(true)

    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: preview.rev,
          selectedGroupIds: preview.selectedGroupIds,
          previewDigest: preview.payloadDigest,
          expectedVersions: preview.expectedVersions,
        },
      }),
    })
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data
    expect(signed.outcome).toBe('committed')

    // 5. 验证已签病历仅含医生手写 + 已采纳普通建议 + 已采纳听写建议，绝不含未采纳普通/口述查体建议
    const detail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(detail.clinicalDocument?.signed).toHaveLength(1)
    expect(detail.clinicalDocument?.signed[0]?.content).toMatchObject({
      chiefComplaint: '医生手写主诉：间断胸闷 3 天。',
      historyOfPresentIllness: hpiQuote,
      priorMedicalHistory: '高血压病史 5 年，规律服药。',
      assessment: '医生手写评估：待排除劳力性心绞痛。',
      disposition: '医生手写计划：完善心电图及心肌酶检查。',
    })
    expect(detail.clinicalDocument?.signed[0]?.content.familyHistory).toBeUndefined()
    expect(detail.clinicalDocument?.signed[0]?.content.physicalExamination).toBe('T 36.5 °C，P 80 次/分，BP 132/84 mmHg。')

    // 6. 模拟刷新重读 changeset：原已提交组清空未采纳草稿，后继草稿组保留剩余未采纳普通建议与口述查体（含 ambientSource）
    const rereadRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(rereadRes.status).toBe(200)
    const reread = readClinicalChangesetResponseSchema.parse(await rereadRes.json()).changeset!
    const committedGroup = reread.groups.find(g => g.groupId === 'note-g1')!
    expect(committedGroup.status).toBe('committed')
    expect(committedGroup.agentDrafts).toEqual([])
    const successor = reread.groups.find(g => g.status === 'draft' && g.groupKind === 'clinical-note')!
    expect(successor.agentDrafts.map(d => d.draftId).sort()).toEqual([
      'draft-ambient-exam-unadopted',
      'draft-normal-family-unadopted',
    ])
    expect(successor.agentDrafts.find(d => d.draftId === 'draft-ambient-exam-unadopted')?.ambientSource).toMatchObject({
      sessionId,
      streamId,
      seq: 0,
      examLane: true,
    })

    // 7. 临床事实总账：仅已采纳的普通听写事实进入可评分/红线采信，未采纳口述查体事实保持未核验
    const ledger = clinicalFactLedgerSchema.parse(
      await (await runtime.app.request(`/api/his/v1/outpatient/cases/${started.caseId}/clinical-fact-ledger`, {
        headers: { cookie: doctorCookie, 'x-clinmesh-practitioner-role': roleId },
      })).json(),
    )
    const ambientFacts = ledger.facts.filter(f => f.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
    expect(ambientFacts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.provenance.recordId)).toEqual([
      `AmbientScribeSegment/${sessionId}:1`,
    ])
    const examFact = ambientFacts.find(f => f.provenance.recordId === `AmbientScribeSegment/${sessionId}:0`)
    expect(examFact?.eligibleForScoringAndRedLine ?? false).toBe(false)

    // 8. 审计日志（FHIR AuditEvent）与 FHIR Provenance 仅关联实际采纳的 Agent A 与 Agent C，绝不含 Agent B / Agent D
    const adoptedAudits = new AuditQuery(runtime.database)
      .list({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })
      .filter(event => event.operation === 'clinical-changeset.draft-adopted')
    expect(adoptedAudits).toHaveLength(2)
    const adoptedAuditEvents = adoptedAudits.map(event =>
      fhirResourceSchema.parse(runtime.fhir.read({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'AuditEvent', event.auditId)),
    )
    const combinedAuditText = JSON.stringify(adoptedAuditEvents)
    expect(combinedAuditText).toContain(agentA.actorId)
    expect(combinedAuditText).toContain(agentC.actorId)
    expect(combinedAuditText).not.toContain(agentB.actorId)
    expect(combinedAuditText).not.toContain(agentD.actorId)

    const provenanceId1 = (signed.groups[0]?.receipt?.data as { provenanceId?: string } | undefined)?.provenanceId
    expect(provenanceId1).toBeTruthy()
    const prov1 = fhirResourceSchema.parse(runtime.fhir.read({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'Provenance', provenanceId1!))
    const prov1Agents = JSON.stringify(prov1.agent ?? [])
    expect(prov1Agents).toContain(agentA.actorId)
    expect(prov1Agents).toContain(agentC.actorId)
    expect(prov1Agents).not.toContain(agentB.actorId)
    expect(prov1Agents).not.toContain(agentD.actorId)

    // 9. 从后继草稿组采纳 Agent D 的口述查体并二次签批（修订病历），第二版 Provenance 仅关联 Agent D，不含 Agent B
    const adoptExamRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: reread.rev,
          scope: 'entry',
          groupId: successor.groupId,
          draftId: 'draft-ambient-exam-unadopted',
        },
      }),
    })
    expect(adoptExamRes.status, await adoptExamRes.clone().text()).toBe(200)
    const readyRevise = adoptClinicalChangesetResponseSchema.parse(await adoptExamRes.json()).data.changeset

    const previewReviseRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: readyRevise.rev,
          selectedGroupIds: [successor.groupId],
        },
      }),
    })
    expect(previewReviseRes.status, await previewReviseRes.clone().text()).toBe(200)
    const previewRevise = previewClinicalChangesetSignResponseSchema.parse(await previewReviseRes.json())
    const signReviseRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: previewRevise.rev,
          selectedGroupIds: previewRevise.selectedGroupIds,
          previewDigest: previewRevise.payloadDigest,
          expectedVersions: previewRevise.expectedVersions,
        },
      }),
    })
    expect(signReviseRes.status, await signReviseRes.clone().text()).toBe(200)
    const signedRevise = signClinicalChangesetResponseSchema.parse(await signReviseRes.json()).data
    const provenanceId2 = (signedRevise.groups[0]?.receipt?.data as { provenanceId?: string } | undefined)?.provenanceId
    expect(provenanceId2).toBeTruthy()
    const prov2 = fhirResourceSchema.parse(runtime.fhir.read({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'Provenance', provenanceId2!))
    const prov2Agents = JSON.stringify(prov2.agent ?? [])
    expect(prov2Agents).toContain(agentD.actorId)
    expect(prov2Agents).not.toContain(agentB.actorId)
  })

  it('AC3：门诊与住院双窗口同修订改变所选组触发预演漂移，旧摘要签批被 409 CHANGESET_PREVIEW_STALE 拒绝且保留新预演；外部版本漂移后刷新不恢复失效预演', async () => {
    const runtime = await createAcceptanceRuntime(cleanups)

    // ── A. 门诊双窗口同修订改变所选组漂移 ──
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const editOpRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: 0,
          edits: [
            {
              groupId: 'op-note',
              groupKind: 'clinical-note',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '双窗口门诊主诉' },
                { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '双窗口门诊评估' },
                { kind: 'set', fieldPath: 'clinicalNote.disposition', value: '双窗口门诊计划' },
              ],
            },
            {
              groupId: 'op-diag',
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items',
                rowId: 'dx-1',
                value: {
                  catalogItemId: 'diagnosis-influenza',
                  role: 'primary',
                },
              }],
            },
          ],
        },
      }),
    })
    expect(editOpRes.status, await editOpRes.clone().text()).toBe(200)
    const opCs = editClinicalChangesetResponseSchema.parse(await editOpRes.json()).data.changeset

    // 窗口 A 预演单组 [op-note] 得摘要 D1
    const opPrevA = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: { subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: opCs.rev, selectedGroupIds: ['op-note'] },
        }),
      },
    )).json())
    // 窗口 B 同 rev 预演双组 [op-note, op-diag] 得摘要 D2
    const opPrevB = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(doctorCookie),
        body: JSON.stringify({
          input: { subjectKind: 'outpatient', subjectId: started.caseId, expectedRev: opCs.rev, selectedGroupIds: ['op-note', 'op-diag'] },
        }),
      },
    )).json())
    expect(opPrevA.rev).toBe(opPrevB.rev)
    expect(opPrevA.payloadDigest).not.toBe(opPrevB.payloadDigest)

    // 窗口 A 持旧摘要 D1 提交签批 -> 409 CHANGESET_PREVIEW_STALE，零业务写入且保留窗口 B 的 lastPreview
    const staleOpSign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: started.caseId,
          expectedRev: opPrevA.rev,
          selectedGroupIds: opPrevA.selectedGroupIds,
          previewDigest: opPrevA.payloadDigest,
          expectedVersions: opPrevA.expectedVersions,
        },
      }),
    })
    expect(staleOpSign.status).toBe(409)
    expect(apiErrorSchema.parse(await staleOpSign.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')

    const opReadAfterStale = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json()).changeset!
    expect(opReadAfterStale.lastPreview?.payloadDigest).toBe(opPrevB.payloadDigest)
    const opDetailAfterStale = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(opDetailAfterStale.clinicalDocument?.signed ?? []).toHaveLength(0)

    // ── B. 住院双窗口同修订改变所选组漂移 + 外部版本变更后刷新不恢复旧预演 ──
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const ipDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)

    const patientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '住院双窗口预演患者', gender: 'male', birthDate: '1975-03-12', identifier: `SYN-W327-IP-${randomUUID()}` },
      }),
    })
    expect(patientRes.status).toBe(200)
    const ipPatient = createPatientResponseSchema.parse(await patientRes.json()).data.patient
    const ipPatientFhir = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${ipPatient.id}`, { headers: { cookie: registrarCookie } })).json(),
    )
    const admitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: ipPatientFhir.id,
          patientVersion: ipPatientFhir.meta!.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(admitRes.status).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
    const receiveRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
      method: 'POST',
      headers: commandHeaders(nurseCookie),
      body: JSON.stringify({ input: { encounterVersion: registered.versionId, bedId: 'bed-general-1' } }),
    })
    expect(receiveRes.status).toBe(200)
    const admitted = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

    // 先确认住院诊断满足用药前提
    const diagConfirmRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admitted.id}/diagnoses/confirm`, {
      method: 'POST',
      headers: commandHeaders(ipDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          expectedRevision: 0,
          entries: [{
            catalogItemId: 'diagnosis-hypertension',
            role: 'primary',
            admissionCondition: '1',
          }],
        },
      }),
    })
    expect(diagConfirmRes.status, await diagConfirmRes.clone().text()).toBe(200)

    const catalog = inpatientFullCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/clinical-catalog', { headers: { cookie: ipDoctorCookie } })).json(),
    )
    const med1 = catalog.medications.find(m => m.id === 'medication-amlodipine')!
    const service1 = catalog.services[0]!
    const buildMedOps = (med: typeof med1, reason: string) => {
      const dose = med.doses[0]!
      const routeCode = med.defaultRouteCode ?? med.allowedRouteCodes[0] ?? 'PO'
      return [
        { kind: 'set' as const, fieldPath: 'inpatientOrder.kind', value: 'medication' },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.duration', value: 'long' },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogItemId', value: med.id },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogVersion', value: med.version },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.doseText', value: dose.doseText },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.doseQuantity', value: dose.quantity },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.frequencyCode', value: 'QD' },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.routeCode', value: routeCode },
        { kind: 'set' as const, fieldPath: 'inpatientOrder.reason', value: reason },
      ]
    }
    const buildServiceOps = (svc: typeof service1, reason: string) => [
      { kind: 'set' as const, fieldPath: 'inpatientOrder.kind', value: 'service' },
      { kind: 'set' as const, fieldPath: 'inpatientOrder.duration', value: 'temporary' },
      { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogItemId', value: svc.id },
      { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogVersion', value: svc.version },
      { kind: 'set' as const, fieldPath: 'inpatientOrder.doseQuantity', value: 1 },
      { kind: 'set' as const, fieldPath: 'inpatientOrder.reason', value: reason },
    ]

    const editIpRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(ipDoctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admitted.id,
          expectedRev: 0,
          edits: [
            { groupId: 'ip-ord-1', groupKind: 'inpatient-order', orderAction: 'issue', action: 'patch', operations: buildMedOps(med1, '住院降压医嘱1') },
            { groupId: 'ip-ord-2', groupKind: 'inpatient-order', orderAction: 'issue', action: 'patch', operations: buildServiceOps(service1, '住院诊疗服务2') },
          ],
        },
      }),
    })
    expect(editIpRes.status, await editIpRes.clone().text()).toBe(200)
    const ipCs = editClinicalChangesetResponseSchema.parse(await editIpRes.json()).data.changeset

    // 住院窗口 A 预演 [ip-ord-1] -> D1；窗口 B 同 rev 预演 [ip-ord-1, ip-ord-2] -> D2
    const ipPrevA = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(ipDoctorCookie),
        body: JSON.stringify({
          input: { subjectKind: 'inpatient', subjectId: admitted.id, expectedRev: ipCs.rev, selectedGroupIds: ['ip-ord-1'] },
        }),
      },
    )).json())
    const ipPrevB = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(ipDoctorCookie),
        body: JSON.stringify({
          input: { subjectKind: 'inpatient', subjectId: admitted.id, expectedRev: ipCs.rev, selectedGroupIds: ['ip-ord-1', 'ip-ord-2'] },
        }),
      },
    )).json())
    expect(ipPrevA.rev).toBe(ipPrevB.rev)
    expect(ipPrevA.payloadDigest).not.toBe(ipPrevB.payloadDigest)

    // 窗口 A 持旧摘要 D1 签批 -> 409 CHANGESET_PREVIEW_STALE，零医嘱写入且保留窗口 B 的 D2
    const staleIpSign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(ipDoctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admitted.id,
          expectedRev: ipPrevA.rev,
          selectedGroupIds: ipPrevA.selectedGroupIds,
          previewDigest: ipPrevA.payloadDigest,
          expectedVersions: ipPrevA.expectedVersions,
        },
      }),
    })
    expect(staleIpSign.status).toBe(409)
    expect(apiErrorSchema.parse(await staleIpSign.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')

    const ipReadAfterStale = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admitted.id}`,
      { headers: { cookie: ipDoctorCookie } },
    )).json()).changeset!
    expect(ipReadAfterStale.lastPreview?.payloadDigest).toBe(ipPrevB.payloadDigest)

    const ipClinicalAfterStale = inpatientFullClinicalSchema.parse(
      await (await runtime.app.request(`/api/his/v1/inpatient/admissions/${admitted.id}/clinical`, {
        headers: { cookie: ipDoctorCookie },
      })).json(),
    )
    expect(ipClinicalAfterStale.orders).toEqual([])

    // 外部再次修改住院诊断推进 Encounter 版本 -> 同 rev 下重读 changeset 不再恢复失效的 lastPreview（返回 null）
    const bumpDiagRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admitted.id}/diagnoses/confirm`, {
      method: 'POST',
      headers: commandHeaders(ipDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: ipClinicalAfterStale.encounterVersion,
          expectedRevision: 1,
          entries: [
            {
              catalogItemId: 'diagnosis-hypertension',
              role: 'primary',
              admissionCondition: '1',
              note: '外部修改触发版本漂移',
            },
          ],
        },
      }),
    })
    expect(bumpDiagRes.status, await bumpDiagRes.clone().text()).toBe(200)

    const ipReadAfterVersionDrift = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admitted.id}`,
      { headers: { cookie: ipDoctorCookie } },
    )).json()).changeset!
    expect(ipReadAfterVersionDrift.rev).toBe(ipCs.rev)
    expect(ipReadAfterVersionDrift.lastPreview).toBeNull()

    // 持旧摘要 D2 签批仍被拒绝（版本冲突或预演失效），零医嘱写入
    const staleAfterDriftSign = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(ipDoctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admitted.id,
          expectedRev: ipPrevB.rev,
          selectedGroupIds: ipPrevB.selectedGroupIds,
          previewDigest: ipPrevB.payloadDigest,
          expectedVersions: ipPrevB.expectedVersions,
        },
      }),
    })
    expect(staleAfterDriftSign.status).toBe(409)
    expect(['CHANGESET_PREVIEW_STALE', 'EXPECTED_VERSION_CONFLICT']).toContain(
      apiErrorSchema.parse(await staleAfterDriftSign.json()).error.code,
    )
  })
})
