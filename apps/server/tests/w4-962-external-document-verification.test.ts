import { openReport, resolveReportDraft } from './fixtures/visit-reports.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { documentReviewResponseSchema, externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { documentReceiptSchema, patientDocumentsSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import jpeg from 'jpeg-js'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditQuery } from '../src/kernel/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  type ExternalDocumentEvidenceChangedHookPayload,
} from '../src/modules/clinical-evidence/index.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import {
  createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime,
} from './fixtures/request-role.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createIndependentReportedLaboratoryRequest,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Test-external-doc-962-Aa1!'
const ISSUE_PATH = '/api/his/v1/identity/patient-channel/entries'
const CHANNEL_PREFIX = '/api/patient-channel'

const roots: string[] = []
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.close()
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

async function bootRuntime() {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-962-'))
  roots.push(dir)
  const runtime = await createClinMeshRuntime({
    databasePath: join(dir, 'main.sqlite'),
    migrationMode: 'apply',
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    demoPassword: PASSWORD,
    authSecret: 'test-auth-secret-962-with-at-least-32-chars',
    cursorSecret: 'test-cursor-secret-962-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-dialogue-model',
    investigationModel: 'fake-investigation-model',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
  })
  runtimes.push(runtime)
  return runtime
}

async function issueAndExchangePrevisit(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  registrarCookie: string,
  registrationId: string,
) {
  const issueRes = await runtime.app.request(ISSUE_PATH, {
    method: 'POST',
    headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
  })
  expect(issueRes.status).toBe(200)
  const { entryToken } = issueEntryResponseSchema.parse(await issueRes.json())
  const exchangeRes = await runtime.app.request(`${CHANNEL_PREFIX}/exchange`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ entryToken: entryToken! }),
  })
  expect(exchangeRes.status).toBe(200)
  const cookie = exchangeRes.headers.get('set-cookie')!.split(';')[0]!
  const pageId = exchangeRes.headers.get('x-patient-page')!
  const session = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).authenticate(cookie.split('=')[1]!)
  return { cookie, pageId, session }
}

async function issueDoctorAssistGrant(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  adminCookie: string,
  operationIds: readonly string[],
) {
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: ORIGIN,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `ext-doc-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  return runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: [...operationIds],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'assist',
      ttlSeconds: 3600,
    },
    randomUUID(),
  )
}

describe('#962 外院资料诊前交付、2步核验采信、3项独立审计事实与原件替换失效', () => {
  it('未上传外院资料时，院内报告回报与签收绝不生成外院资料，也永不替代外院核验', async () => {
    const runtime = await bootRuntime()
    const { doctorCookie, request, started } = await createIndependentReportedLaboratoryRequest(runtime, PASSWORD)

    await openReport(runtime, doctorCookie, started.encounterId, request.report)
    await resolveReportDraft(runtime, doctorCookie, started.caseId, 'sign')

    // 即使院内报告已回报并完成签收，外院资料列表仍为空且 patient_document 零行
    const listRes = await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}/external-documents`, {
      headers: { cookie: doctorCookie },
    })
    expect(listRes.status).toBe(200)
    expect(externalDocumentsSchema.parse(await listRes.json())).toEqual({ documents: [] })
    expect(runtime.database.driver.prepare('SELECT count(*) AS total FROM patient_document').get()).toEqual({ total: 0 })
    expect(
      runtime.database.driver
        .prepare("SELECT count(*) AS total FROM audit_log WHERE operation IN ('evidence.document.viewed','evidence.document.verified','evidence.document.adopted')")
        .get(),
    ).toEqual({ total: 0 })
  })

  it('已上传外院报告未开院内检查即可核验；打开原件幂等留痕 viewed，verify-and-adopt 单事务留痕 3 项独立审计事实、失败原子回滚、重复请求幂等复原', async () => {
    const runtime = await bootRuntime()
    const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const material = {
      institution: '青川市第二医院（合成）',
      title: '冠脉 CTA 文字报告',
      date: '2026-08-20',
      page: 2,
      finding: '左前降支近段混合斑块，局部管腔中度狭窄。左主干、回旋支及右冠状动脉未见明显狭窄。建议结合症状及功能评估。',
      stenosis: 'moderate' as const,
    }
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
    evidence.attachPatientMaterialReader?.(input =>
      input.registrationId === registration.registrationId ? material : undefined)

    const committedEvents: ExternalDocumentEvidenceChangedHookPayload[] = []
    const unsubscribe = evidence.onExternalDocumentChanged?.(event => committedEvents.push(event))
    expect(unsubscribe).toBeTypeOf('function')

    const { cookie, pageId, session } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
    const submitMaterialRes = await runtime.app.request(`${CHANNEL_PREFIX}/documents/material`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'idempotency-key': randomUUID() },
    })
    expect(submitMaterialRes.status).toBe(200)
    const receipt = documentReceiptSchema.parse(await submitMaterialRes.json())

    // 开始接诊（全程零院内检验检查医嘱）
    const startRes = await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registration.encounterId}`]: '2',
          [`Task/${triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    })
    expect(startRes.status).toBe(200)

    const basePath = `/api/his/v1/doctor/cases/${caseId}/external-documents`
    const countAudit = (operation: string) =>
      (runtime.database.driver
        .prepare("SELECT count(*) AS total FROM audit_log WHERE operation=? AND outcome='success'")
        .get(operation) as { total: number }).total

    // 1. 医生连续两次打开原件：原件查看（evidence.document.viewed）仅幂等记录 1 次
    const originalUrl = `/api/clinical-evidence/cases/${caseId}/originals/${receipt.documentId}/1`
    const firstRead = await runtime.app.request(originalUrl, { headers: { cookie: doctorCookie } })
    expect(firstRead.status).toBe(200)
    expect(await firstRead.json()).toEqual({ ...material, patientId: session.patientId })
    const secondRead = await runtime.app.request(originalUrl, { headers: { cookie: doctorCookie } })
    expect(secondRead.status).toBe(200)
    expect(countAudit('evidence.document.viewed')).toBe(1)

    // 列表反映 viewedByMe: true 且尚未核实采信
    const listBefore = externalDocumentsSchema.parse(
      await (await runtime.app.request(basePath, { headers: { cookie: doctorCookie } })).json(),
    )
    expect(listBefore.documents[0]).toMatchObject({
      documentId: receipt.documentId,
      viewedByMe: true,
      verifiedByMe: false,
      accepted: [],
    })

    // 2. 越权与版本漂移拦截
    const reviewReq = (body: object, idempotencyKey = randomUUID(), cookieHeader = doctorCookie) =>
      runtime.app.request(`${basePath}/review`, {
        method: 'POST',
        headers: commandHeaders(cookieHeader, idempotencyKey),
        body: JSON.stringify({ input: body }),
      })

    const basePayload = {
      documentId: receipt.documentId,
      version: 1,
      patientId: session.patientId,
      metric: 'external-report-finding',
      page: material.page,
      decision: 'verify-and-adopt',
    }
    expect((await reviewReq(basePayload, randomUUID(), registrarCookie)).status).toBe(403)
    expect((await reviewReq({ ...basePayload, patientId: 'other-patient' })).status).toBe(403)
    expect((await reviewReq({ ...basePayload, version: 2 })).status).toBe(409)
    expect((await reviewReq({ ...basePayload, page: 99 })).status).toBe(409)

    // 3. 事务原子性：模拟采信阶段 clinical_fact_verification 写入失败，verify 与 adopt 与审计均原子回滚，且不触发 post-commit 钩子
    const db = runtime.database.driver
    db.exec("CREATE TEMP TRIGGER fail_verify_adopt BEFORE INSERT ON clinical_fact_verification BEGIN SELECT RAISE(ABORT,'synthetic-rollback'); END")
    const rollbackKey = randomUUID()
    const failedRes = await reviewReq(basePayload, rollbackKey)
    expect(failedRes.status).toBeGreaterThanOrEqual(400)
    db.exec('DROP TRIGGER fail_verify_adopt')

    expect(
      db.prepare('SELECT verified_by FROM patient_document WHERE document_id=?').get(receipt.documentId),
    ).toEqual({ verified_by: null })
    expect(countAudit('evidence.document.verified')).toBe(0)
    expect(countAudit('evidence.document.adopted')).toBe(0)
    expect(committedEvents).toHaveLength(0)

    // 4. 解除故障后同键提交 verify-and-adopt：单事务提交查看/核实/采信 3 项独立审计事实并触发 post-commit 钩子
    const okRes = await reviewReq(basePayload, rollbackKey)
    expect(okRes.status).toBe(200)
    const okParsed = documentReviewResponseSchema.parse(await okRes.json())
    expect(okParsed.data).toMatchObject({
      documentId: receipt.documentId,
      version: 1,
      metric: 'external-report-finding',
      decision: 'verify-and-adopt',
      factId: expect.any(String),
    })

    // 重复请求同幂等键：原样重放，无重复事实与审计
    const replayRes = await reviewReq(basePayload, rollbackKey)
    expect(replayRes.status).toBe(200)
    expect(await replayRes.json()).toEqual(okParsed)

    // 新幂等键重复采信同一所见：409 拒绝
    expect((await reviewReq(basePayload, randomUUID())).status).toBe(409)

    // 验证 3 项独立审计事实均精确留痕 1 次，且全量审计哈希链完好
    expect(countAudit('evidence.document.viewed')).toBe(1)
    expect(countAudit('evidence.document.verified')).toBe(1)
    expect(countAudit('evidence.document.adopted')).toBe(1)
    expect(new AuditQuery(runtime.database).verifyChain({ workspaceId: session.workspaceId, epoch: session.epoch }).ok).toBe(true)

    // 验证临床事实总账已生效且 post-commit 钩子精确收到 1 次 adopted 信号
    const ledgerRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, {
      headers: { cookie: doctorCookie },
    })
    const externalFacts = clinicalFactLedgerSchema
      .parse(await ledgerRes.json())
      .facts.filter(f => f.provenance.recordId === `DocumentReference/${receipt.documentId}`)
    expect(externalFacts).toHaveLength(1)
    expect(externalFacts[0]).toMatchObject({
      eligibleForScoringAndRedLine: true,
      institutionScope: 'external',
      value: { rawText: expect.stringContaining('左前降支近段混合斑块') },
    })
    expect(committedEvents).toHaveLength(1)
    expect(committedEvents[0]).toMatchObject({
      changeKind: 'adopted',
      patientId: session.patientId,
      caseId,
      documentId: receipt.documentId,
      documentVersion: 1,
      factId: okParsed.data.factId,
      metric: 'external-report-finding',
    })
    unsubscribe?.()
  })

  it('医生选择忽略所见时不写入临床事实；原件替换后旧采信依据立即失效、历史版本与批注保留、受影响草稿标过期并触发刷新钩子', async () => {
    const runtime = await bootRuntime()
    const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
    const events: ExternalDocumentEvidenceChangedHookPayload[] = []
    const unsubscribe = evidence.onExternalDocumentChanged?.(event => events.push(event))

    const { cookie, pageId, session } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
    const image = jpeg.encode({ data: Buffer.alloc(16, 42), width: 2, height: 2 }).data
    const uploadRes = await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'image/jpeg',
        'x-document-institution': encodeURIComponent('外院体检中心'),
        'x-document-date': '2026-08-21',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(image),
    })
    expect(uploadRes.status).toBe(200)
    const firstDoc = documentReceiptSchema.parse(await uploadRes.json())

    // 开始接诊
    expect(
      (await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${registration.encounterId}`]: '2',
            [`Task/${triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      })).status,
    ).toBe(200)

    const basePath = `/api/his/v1/doctor/cases/${caseId}/external-documents`
    // 先忽略一次不采信
    const ignoreRes = await runtime.app.request(`${basePath}/review`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          documentId: firstDoc.documentId,
          version: 1,
          patientId: session.patientId,
          metric: '13457-7',
          value: 4.5,
          unit: 'mmol/L',
          page: 1,
          institution: '外院体检中心',
          date: '2026-08-21',
          decision: 'ignore',
          previousFactId: null,
        },
      }),
    })
    expect(ignoreRes.status).toBe(200)
    expect(events).toHaveLength(0)

    // 采信指标（单事务同时留痕 viewed / verified / adopted）
    const adoptRes = await runtime.app.request(`${basePath}/review`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          documentId: firstDoc.documentId,
          version: 1,
          patientId: session.patientId,
          metric: '13457-7',
          value: 4.5,
          unit: 'mmol/L',
          page: 1,
          institution: '外院体检中心',
          date: '2026-08-21',
          decision: 'adopt',
          previousFactId: null,
        },
      }),
    })
    expect(adoptRes.status).toBe(200)
    const adoptedReceipt = documentReviewResponseSchema.parse(await adoptRes.json())
    expect(adoptedReceipt.data.factId).toBeTruthy()

    // 智能体提出一条未采用草稿（基于当前证据）
    const grant = await issueDoctorAssistGrant(runtime, adminCookie, [
      'clinical-changeset.read',
      'clinical-changeset.propose',
    ])
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseId,
          expectedRev: 0,
          turnId: 'turn-ext-doc-1',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              draftId: 'draft-based-on-ext-doc',
              fieldPath: 'clinicalNote.assessment',
              operation: 'set',
              value: '参考外院 LDL-C 4.5 mmol/L，考虑血脂异常。',
            }],
          }],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)

    // 既有有效诊前会话按原权限完成核对后补传替换原件（同一有效会话在当次就诊进行中仍可按原权限补传替换）
    runtime.database.driver.prepare(`INSERT INTO registration
      (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
      SELECT workspace_id,epoch,'prior-962',case_id,'prior-962',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
      FROM registration WHERE registration_id=?`).run(registration.registrationId)
    expect(
      (await runtime.app.request(`${CHANNEL_PREFIX}/verify`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          cookie,
          'x-patient-page': pageId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ birthDate: '1990-05-10' }),
      })).status,
    ).toBe(200)

    const replacementImage = jpeg.encode({ data: Buffer.alloc(16, 200), width: 2, height: 2 }).data
    const replaceRes = await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'image/jpeg',
        'x-supplements': firstDoc.documentId,
        'x-document-version': '1',
        'x-document-institution': encodeURIComponent('外院体检中心（更正版）'),
        'x-document-date': '2026-08-22',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(replacementImage),
    })
    expect(replaceRes.status).toBe(200)
    const replacementDoc = documentReceiptSchema.parse(await replaceRes.json())

    // 被替换的旧原件不再允许继续采信（409 冲突拦截）
    expect(
      (await runtime.app.request(`${basePath}/review`, {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            documentId: firstDoc.documentId,
            version: 1,
            patientId: session.patientId,
            metric: '2093-3',
            value: 5.5,
            unit: 'mmol/L',
            page: 1,
            institution: '外院体检中心',
            date: '2026-08-21',
            decision: 'adopt',
            previousFactId: null,
          },
        }),
      })).status,
    ).toBe(409)

    // 1. 旧采信依据立即从有效临床事实总账失效
    const ledgerAfter = clinicalFactLedgerSchema.parse(
      await (await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(ledgerAfter.facts.filter(f => f.provenance.recordId === `DocumentReference/${firstDoc.documentId}`)).toEqual([])

    // 2. 历史版本与批注/核验记录完整保留在库内，不被物理删除
    expect(
      runtime.database.driver
        .prepare('SELECT count(*) AS total FROM patient_document WHERE document_id IN (?,?)')
        .get(firstDoc.documentId, replacementDoc.documentId),
    ).toEqual({ total: 2 })
    expect(
      runtime.database.driver
        .prepare('SELECT count(*) AS total FROM clinical_reported_fact WHERE reported_fact_id=?')
        .get(adoptedReceipt.data.factId),
    ).toEqual({ total: 1 })
    expect(
      runtime.database.driver
        .prepare('SELECT count(*) AS total FROM clinical_fact_verification WHERE fact_id=?')
        .get(adoptedReceipt.data.factId),
    ).toEqual({ total: 1 })

    // 3. 受影响开放草稿自动标记过期（stale）
    const changesetRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(changesetRes.status).toBe(200)
    const draftAfterReplace = readClinicalChangesetResponseSchema
      .parse(await changesetRes.json())
      .changeset!.groups.find(g => g.groupKind === 'clinical-note')!
      .agentDrafts.find(d => d.draftId === 'draft-based-on-ext-doc')!
    expect(draftAfterReplace.stale).toBe(true)
    expect(draftAfterReplace.staleReason).toContain(`external-document-replaced:${firstDoc.documentId}`)

    // 4. post-commit 钩子先后收到 adopted 与 replaced 信号（含受影响 caseId 与旧 factId）
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      changeKind: 'adopted',
      documentId: firstDoc.documentId,
      caseId,
      factId: adoptedReceipt.data.factId,
    })
    expect(events[1]).toMatchObject({
      changeKind: 'replaced',
      documentId: replacementDoc.documentId,
      supersededDocumentId: firstDoc.documentId,
      patientId: session.patientId,
      caseId,
      invalidatedFactIds: [adoptedReceipt.data.factId],
    })
    unsubscribe?.()
  })
})

it('PF-03 初诊接诊关闭问答，原手机可换版本次上传，旧窗失效并撤回采信', async () => {
  const runtime = await bootRuntime()
  const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
  const { cookie, pageId } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
  const headers = { origin: ORIGIN, cookie, 'x-patient-page': pageId }
  const upload = (target?: string, key = randomUUID()) => runtime.app.request(CHANNEL_PREFIX + '/documents', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': key,
      ...(target && { 'x-supplements': target, 'x-document-version': '1' }) },
    body: new Uint8Array(jpeg.encode({ data: Buffer.alloc(16, target ? 86 : 32), width: 2, height: 2 }).data),
  })
  const first = documentReceiptSchema.parse(await (await upload()).json())
  const available = async () => patientDocumentsSchema.parse(await (await runtime.app.request(CHANNEL_PREFIX + '/documents', { headers })).json())
  expect(await available()).not.toHaveProperty('replaceable')
  expect((await upload(first.documentId)).status).toBe(403)
  expect((await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${registration.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1',
    } }),
  })).status).toBe(200)
  expect((await runtime.app.request(CHANNEL_PREFIX + '/previsit/task', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'message', revision: 0, text: '补充说明' }),
  })).status).toBe(409)
  const path = `/api/his/v1/doctor/cases/${caseId}/external-documents`
  const list = async () => externalDocumentsSchema.parse(await (await runtime.app.request(path, {
    headers: { cookie: doctorCookie },
  })).json()).documents
  const patientId = (await list()).find(item => item.documentId === first.documentId)!.patientId
  const review = (documentId: string) => runtime.app.request(path + '/review', {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ input: { patientId, documentId, version: 1, metric: '13457-7', value: 3.6,
      unit: 'mmol/L', page: 1, institution: '合成医院', date: '2026-08-20', decision: 'adopt', previousFactId: null } }),
  })
  expect((await review(first.documentId)).status).toBe(200)
  expect(await available()).toMatchObject({ verified: false, documents: [], replaceable: [first] })
  expect((await upload(randomUUID())).status).toBe(403)
  const key = randomUUID()
  const replacement = await upload(first.documentId, key)
  expect(replacement.status).toBe(200)
  const next = documentReceiptSchema.parse(await replacement.json())
  expect(await available()).toMatchObject({ verified: false, documents: [], replaceable: [next] })
  expect(documentReceiptSchema.parse(await (await upload(first.documentId, key)).json())).toEqual(next)
  expect((await upload(first.documentId)).status).toBe(409)
  const stale = await review(first.documentId)
  expect(stale.status).toBe(409)
  expect(apiErrorSchema.parse(await stale.json()).error).toMatchObject({ code: 'DOCUMENT_CONFLICT', message: '请刷新资料列表' })
  const documents = await list()
  expect(documents.find(item => item.documentId === first.documentId)).toMatchObject({
    hasSupplement: true, accepted: [], withdrawn: true,
  })
  expect(documents.find(item => item.documentId === next.documentId)).toMatchObject({
    supplements: first.documentId, edition: 2, verifiedByMe: false, accepted: [],
  })
  expect((await review(next.documentId)).status).toBe(409)
  const adopt = (checks?: object) => runtime.app.request(path + '/review', {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ input: { patientId, documentId: next.documentId, version: 1, metric: 'external-report-finding',
      decision: 'verify-and-adopt', page: 1, checks,
      transcription: { institution: '合成医院', date: '2026-08-21', title: '冠脉 CTA', finding: '合成核对所见' } } }),
  })
  const checks = { identity: true, origin: true, finding: true }
  expect((await adopt(checks)).status).toBe(409)
  expect((await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/originals/${next.documentId}/1`, {
    headers: { cookie: doctorCookie },
  })).status).toBe(200)
  expect((await adopt()).status).toBe(409)
  expect((await adopt({ ...checks, finding: false })).status).toBe(400)
  expect((await adopt(checks)).status).toBe(200)
  expect((await list()).find(item => item.documentId === next.documentId)).toMatchObject({
    verifiedByMe: true, accepted: [{ description: expect.stringContaining('合成核对所见') }],
  })
  const ledger = clinicalFactLedgerSchema.parse(await (await runtime.app.request(
    `/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, { headers: { cookie: doctorCookie } },
  )).json())
  expect(ledger.facts.some(fact => fact.provenance.recordId === 'DocumentReference/' + first.documentId)).toBe(false)
  expect(ledger.facts.some(fact => fact.provenance.recordId === 'DocumentReference/' + next.documentId)).toBe(true)
})
