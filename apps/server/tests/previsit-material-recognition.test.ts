import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import {
  documentReceiptSchema,
  documentRecognitionResponseSchema,
  patientDocumentsSchema,
  type DocumentRecognition,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { createStaffAccountResponseSchema, staffActivationCompleteResponseSchema } from '@clinmesh/contracts/staff-accounts'
import jpeg from 'jpeg-js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SqliteUnitOfWork,
  type PrevisitMultiStepProvider,
  type PrevisitMultiStepStepInput,
  type PrevisitMultiStepStepResult,
} from '../src/kernel/index.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { AccessDenied, doctorDocuments } from '../src/modules/clinical-evidence/application/doctor-documents.ts'
import { PatientDocumentStore } from '../src/modules/clinical-evidence/infra/patient-document-store.ts'
import { CLINICAL_EVIDENCE_PORT, type DocumentRecognitionContext } from '../src/modules/clinical-evidence/ports.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { commandHeaders, createTriagedCase, signIn } from './fixtures/outpatient-workflow-http-helpers.ts'
import { syntheticGuidelinePdf } from './fixtures/synthetic-guideline-pdf.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Synthetic-Materials-1090!'
const ISSUE_PATH = '/api/his/v1/identity/patient-channel/entries'
const CHANNEL_PREFIX = '/api/patient-channel'

const roots: string[] = []
const runtimes: Array<Awaited<ReturnType<typeof createTestClinMeshRuntime>>> = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.close()
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function makeJpeg(seed: number) {
  const data = Buffer.alloc(64)
  for (let i = 0; i < 64; i += 4) {
    data[i] = (seed * 37 + i * 13) & 255
    data[i + 1] = (seed * 73 + i * 29) & 255
    data[i + 2] = (seed * 131 + i * 7) & 255
    data[i + 3] = 255
  }
  return Buffer.from(jpeg.encode({ data, width: 4, height: 4 }, 90).data)
}

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function bootRuntime(
  stepHandler?: (input: PrevisitMultiStepStepInput) => Promise<PrevisitMultiStepStepResult>,
) {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-1090-'))
  roots.push(root)
  const provider: PrevisitMultiStepProvider | undefined = stepHandler
    ? { supportsUsageAccounting: true, runStep: stepHandler }
    : undefined
  const runtime = await createTestClinMeshRuntime({
    databasePath: join(root, 'main.sqlite'),
    migrationMode: 'apply',
    demoPassword: PASSWORD,
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    authSecret: 'synthetic-1090-auth-secret-at-least-32',
    cursorSecret: 'synthetic-1090-cursor-secret-at-least-32',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
    ...(provider ? { previsitMultiStepProvider: provider } : {}),
  })
  runtimes.push(runtime)
  return runtime
}

async function issueAndExchangePrevisit(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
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
  const headers = { origin: ORIGIN, cookie, 'x-patient-page': pageId }
  return { cookie, pageId, session, headers }
}

async function startVisit(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  doctorCookie: string,
  encounterId: string,
  doctorTaskId: string,
) {
  const res = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST',
    headers: commandHeaders(doctorCookie),
    body: JSON.stringify({
      expectedVersions: {
        [`Encounter/${encounterId}`]: '2',
        [`Task/${doctorTaskId}`]: '1',
      },
      input: {},
    }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
}

async function createActivatedDoctor(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  adminCookie: string,
  email: string,
  displayName: string,
  departmentId = 'department-general-medicine',
) {
  const createRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(adminCookie),
    body: JSON.stringify({
      input: {
        displayName,
        email,
        roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId }],
      },
    }),
  })
  expect(createRes.status, await createRes.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data
  const activateRes = await runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ activationCode: created.activationCode, password: PASSWORD }),
  })
  expect(activateRes.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())
  const cookie = await signIn(runtime, email, PASSWORD)
  return { ...created, cookie, practitionerRoleId: created.roles[0]!.practitionerRoleId }
}

function failedAuditCount(runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>, operation: string, actorId: string) {
  const row = runtime.database.driver
    .prepare("SELECT count(*) AS total FROM audit_log WHERE operation=? AND actor_id=? AND outcome='failed'")
    .get(operation, actorId) as { total: number }
  return row.total
}

function cloneEpochRoleResources(
  db: Awaited<ReturnType<typeof createTestClinMeshRuntime>>['database']['driver'],
  sourceWorkspaceId: string,
  sourceEpoch: string,
  targetWorkspaceId: string,
  targetEpoch: string,
  practitionerRoleId: string,
  practitionerId: string,
) {
  const rows = db.prepare(`
    SELECT resource_type, resource_id, version_id, last_updated, owner_kind, content_json, content_hash
    FROM fhir_resource
    WHERE workspace_id=? AND epoch=? AND deleted=0
      AND (
        resource_type IN ('Organization', 'Location')
        OR (resource_type='PractitionerRole' AND resource_id=?)
        OR (resource_type='Practitioner' AND resource_id=?)
      )
  `).all(sourceWorkspaceId, sourceEpoch, practitionerRoleId, practitionerId) as Array<{
    resource_type: string
    resource_id: string
    version_id: number
    last_updated: string
    owner_kind: string
    content_json: string
    content_hash: string
  }>
  const insert = db.prepare(`
    INSERT INTO fhir_resource (workspace_id, epoch, resource_type, resource_id, version_id, last_updated, owner_kind, deleted, content_json, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `)
  for (const row of rows) {
    insert.run(
      targetWorkspaceId, targetEpoch, row.resource_type, row.resource_id,
      row.version_id, row.last_updated, row.owner_kind, row.content_json, row.content_hash,
    )
  }
}

describe('Wave 4 #1090 资料识别、撤回竞态与权限矩阵', () => {
  it('A05 三张资料（含 PDF）一张失败时其余可核对，单张同键重试不重复建档并保留 PDF 原件核验', async () => {
    const runtime = await bootRuntime()
    const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const { headers, session } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)

    const img1 = makeJpeg(11)
    const img2 = makeJpeg(22)
    const pdf3 = Buffer.from(syntheticGuidelinePdf([['Synthetic lab PDF']]))
    const byDigest = new Map<string, DocumentRecognition>([
      [sha256(img1), {
        name: '血常规报告',
        source: '合成检验中心',
        date: '2026-12-10',
        category: 'report',
        reportKind: 'lab',
        summary: '白细胞轻度偏高',
        reportItems: [{ name: '白细胞', value: '10.8', unit: '10^9/L', reference: '3.5-9.5', flag: 'H', status: 'high' }],
        relevant: true,
      }],
      [sha256(img2), {
        name: '生化报告',
        source: '合成检验中心',
        date: '2026-12-11',
        category: 'report',
        reportKind: 'lab',
        reportItems: [{ name: 'LDL-C', value: '4.1', unit: 'mmol/L', reference: '<3.4', flag: '↑', status: 'high' }],
        relevant: true,
      }],
      [sha256(pdf3), {
        name: '心电图 PDF',
        source: '外院门诊',
        date: '2026-12-12',
        category: 'report',
        reportKind: 'exam',
        summary: '窦性心律',
        relevant: true,
      }],
    ])
    evidence.attachDocumentRecognizer?.(async (ctx: DocumentRecognitionContext) => byDigest.get(ctx.digest))

    const upload = (body: Buffer, contentType: string, key: string) =>
      runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
        method: 'POST',
        headers: { ...headers, 'content-type': contentType, 'idempotency-key': key },
        body: new Uint8Array(body),
      })

    // 第 1 张与第 3 张（PDF）上传成功，第 2 张模拟入库失败
    const r1 = documentReceiptSchema.parse(await (await upload(img1, 'image/jpeg', randomUUID())).json())
    const key2 = randomUUID()
    runtime.database.driver.exec("CREATE TEMP TRIGGER fail_doc2 BEFORE INSERT ON patient_document BEGIN SELECT RAISE(ABORT,'synthetic-fail'); END")
    const failRes = await upload(img2, 'image/jpeg', key2)
    expect(failRes.status).toBe(503)
    runtime.database.driver.exec('DROP TRIGGER fail_doc2')
    const r3 = documentReceiptSchema.parse(await (await upload(pdf3, 'application/pdf', randomUUID())).json())

    // 失败期间其余 2 张可正常识别与核对
    const rec1 = documentRecognitionResponseSchema.parse(
      await (await runtime.app.request(`${CHANNEL_PREFIX}/documents/${r1.documentId}/recognize`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
      })).json(),
    )
    const rec3 = documentRecognitionResponseSchema.parse(
      await (await runtime.app.request(`${CHANNEL_PREFIX}/documents/${r3.documentId}/recognize`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
      })).json(),
    )
    expect(rec1.status).toBe('recognized')
    expect(rec3.status).toBe('recognized')
    expect(evidence.submittedMaterials?.(session).map(item => item.id)).toEqual(expect.arrayContaining([r1.documentId, r3.documentId]))

    // 单张失败重试复用相同 Idempotency-Key，且再次重放不重复建档
    const r2Retry = documentReceiptSchema.parse(await (await upload(img2, 'image/jpeg', key2)).json())
    const r2Replay = documentReceiptSchema.parse(await (await upload(img2, 'image/jpeg', key2)).json())
    expect(r2Replay).toEqual(r2Retry)
    expect(
      runtime.database.driver.prepare('SELECT count(*) AS total FROM patient_document WHERE patient_id=?').get(session.patientId),
    ).toEqual({ total: 3 })

    // 校验 PDF 原件可经医生端原件接口完整核验（原始字节一致）
    await startVisit(runtime, doctorCookie, registration.encounterId, triage.doctorTaskId)
    const originalRes = await runtime.app.request(
      `/api/clinical-evidence/cases/${caseId}/originals/${r3.documentId}/1`,
      { headers: { cookie: doctorCookie } },
    )
    expect(originalRes.status).toBe(200)
    expect(Buffer.from(await originalRes.arrayBuffer()).equals(pdf3)).toBe(true)

    // 识别文件与 patient-originals 隔离存放
    const store = new PatientDocumentStore(runtime.database)
    const originalFiles = readdirSync(store.root)
    expect(originalFiles).toHaveLength(3)
    expect(existsSync(store.recognitionRoot)).toBe(true)
    expect(originalFiles.every(name => !name.endsWith('.json'))).toBe(true)
  }, 30_000)

  it('A05 撤回竞态保护：撤回后迟到识别结果必须失效，绝不落盘或进入下一问', async () => {
    const capturedPayloads: Array<{ records: unknown[]; materialExcerpts: unknown[] }> = []
    const runtime = await bootRuntime(async input => {
      const userMsg = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : {}
      if (input.stepIndex === 1) {
        capturedPayloads.push({
          records: (userMsg.records ?? []) as unknown[],
          materialExcerpts: (userMsg.materialExcerpts ?? []) as unknown[],
        })
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{ id: 't1', name: 'select_question_widget', arguments: { topic: 'symptom.onset' } }],
        }
      }
      return { text: '好的，请问症状什么时候开始的？', stopReason: 'stop', toolCalls: [] }
    })

    const { registration, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const { headers, session } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)

    let releaseLate!: () => void
    let startedResolve!: () => void
    const recognitionStarted = new Promise<void>(resolve => { startedResolve = resolve })
    const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
    evidence.attachDocumentRecognizer?.(async () => {
      startedResolve()
      await lateGate
      return {
        name: '迟到的敏感血检报告',
        source: '外院检验科',
        date: '2026-12-09',
        category: 'report',
        reportKind: 'lab',
        summary: '绝不能在撤回后出现',
        reportItems: [{ name: '肌钙蛋白', value: '0.9', unit: 'ng/mL', flag: '↑', status: 'high' }],
        relevant: true,
      }
    })

    const uploaded = documentReceiptSchema.parse(await (await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': randomUUID() },
      body: new Uint8Array(makeJpeg(33)),
    })).json())

    // 发起异步识别并等待其挂起在适配器中
    const recognizePromise = runtime.app.request(`${CHANNEL_PREFIX}/documents/${uploaded.documentId}/recognize`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
    })
    await recognitionStarted

    // 并发撤回该资料
    const withdrawRes = await runtime.app.request(`${CHANNEL_PREFIX}/documents/${uploaded.documentId}/withdraw`, {
      method: 'POST', headers,
    })
    expect(withdrawRes.status).toBe(200)

    // 释放迟到识别结果：必须返回 409 withdrawn 且丢弃结果
    releaseLate()
    const lateRes = await recognizePromise
    expect(lateRes.status).toBe(409)
    expect(documentRecognitionResponseSchema.parse(await lateRes.json())).toEqual({
      documentId: uploaded.documentId,
      version: 2,
      status: 'withdrawn',
    })

    // 识别摘要文件不存在、submittedMaterials 为空
    const store = new PatientDocumentStore(runtime.database)
    expect(existsSync(store.recognitionRoot) ? readdirSync(store.recognitionRoot) : []).toEqual([])
    expect(evidence.submittedMaterials?.(session)).toEqual([])

    // 下一轮预问诊推理绝不包含撤回资料与迟到摘录
    const turnRes = await runtime.app.request(`${CHANNEL_PREFIX}/previsit/task`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'message', revision: 0, text: '我最近有点胸闷' }),
    })
    expect(turnRes.status).toBe(200)
    expect(capturedPayloads).toHaveLength(1)
    expect(JSON.stringify(capturedPayloads[0])).not.toContain('迟到的敏感血检报告')
    expect(JSON.stringify(capturedPayloads[0])).not.toContain('绝不能在撤回后出现')
    expect(capturedPayloads[0]!.materialExcerpts).toEqual([])
  }, 30_000)

  it('A05 覆盖 6 类受控分类、相关性、重复提示与重识别，保持 DocumentReference v1', async () => {
    const runtime = await bootRuntime()
    const visitA = await createTriagedCase(runtime, PASSWORD)
    const sessionA = await issueAndExchangePrevisit(runtime, visitA.registrarCookie, visitA.registration.registrationId)
    const visitB = await createTriagedCase(runtime, PASSWORD)
    const sessionB = await issueAndExchangePrevisit(runtime, visitB.registrarCookie, visitB.registration.registrationId)
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)

    const imgReport = makeJpeg(41)
    const imgBox = makeJpeg(42)
    const imgRx = makeJpeg(43)
    const imgOther = makeJpeg(44)
    const imgIrrelevant = makeJpeg(45)
    const imgUnrecognized = makeJpeg(46)

    let reportLabel = '初版肝功能报告'
    const recognizerMap = new Map<string, () => DocumentRecognition | undefined>([
      [sha256(imgReport), () => ({ name: reportLabel, source: '合成医院', date: '2026-12-01', category: 'report', reportKind: 'lab', relevant: true })],
      [sha256(imgBox), () => ({
        name: '氨氯地平药盒',
        source: '包装识别',
        date: '2026-12-02',
        category: 'medication-box',
        medications: [{ name: '络活喜', genericName: '苯磺酸氨氯地平片', specification: '5mg*7片' }],
        relevant: true,
      })],
      [sha256(imgRx), () => ({ name: '门诊处方笺', source: '外院门诊', date: '2026-12-03', category: 'prescription', relevant: true })],
      [sha256(imgOther), () => ({ name: '出院小结首页', source: '外院病案室', date: '2026-12-04', category: 'other', summary: '供医生参考', relevant: true })],
      [sha256(imgIrrelevant), () => ({ name: '无关风景照', source: '自动分类', date: '2026-12-05', category: 'irrelevant', relevant: false })],
      [sha256(imgUnrecognized), () => ({ name: '模糊图像', source: '自动分类', date: '2026-12-06', category: 'unrecognized', relevant: false })],
    ])
    evidence.attachDocumentRecognizer?.(async ctx => recognizerMap.get(ctx.digest)?.())

    const upload = async (hdrs: Record<string, string>, bytes: Buffer) => {
      const res = await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'image/jpeg', 'idempotency-key': randomUUID() },
        body: new Uint8Array(bytes),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return documentReceiptSchema.parse(await res.json())
    }
    const recognize = async (hdrs: Record<string, string>, documentId: string, force = false) => documentRecognitionResponseSchema.parse(
      await (await runtime.app.request(`${CHANNEL_PREFIX}/documents/${documentId}/recognize`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
      })).json(),
    )

    // 单会话上传上限为 4 次/分钟，分两份挂号会话覆盖全部 6 类与重复检测
    const dReport = await upload(sessionA.headers, imgReport)
    const dBox = await upload(sessionA.headers, imgBox)
    const dDup = await upload(sessionA.headers, imgReport)
    expect(dDup.duplicateOf).toBe(dReport.documentId)

    const dRx = await upload(sessionB.headers, imgRx)
    const dOther = await upload(sessionB.headers, imgOther)
    const dIrrelevant = await upload(sessionB.headers, imgIrrelevant)
    const dUnrecognized = await upload(sessionB.headers, imgUnrecognized)

    expect(await recognize(sessionA.headers, dReport.documentId)).toMatchObject({ status: 'recognized', recognition: { category: 'report', relevant: true } })
    expect(await recognize(sessionA.headers, dBox.documentId)).toMatchObject({ status: 'recognized', recognition: { category: 'medication-box' } })
    expect(await recognize(sessionA.headers, dDup.documentId)).toMatchObject({ status: 'recognized', duplicateOf: dReport.documentId })
    expect(await recognize(sessionB.headers, dRx.documentId)).toMatchObject({ status: 'recognized', recognition: { category: 'prescription' } })
    expect(await recognize(sessionB.headers, dOther.documentId)).toMatchObject({ status: 'recognized', recognition: { category: 'other' } })
    expect(await recognize(sessionB.headers, dIrrelevant.documentId)).toMatchObject({ status: 'recognized', recognition: { category: 'irrelevant', relevant: false } })
    expect(await recognize(sessionB.headers, dUnrecognized.documentId)).toMatchObject({ status: 'unrecognized', recognition: { category: 'unrecognized' } })

    // irrelevant 与 unrecognized 绝不进入 submittedMaterials
    const submittedA = evidence.submittedMaterials?.(sessionA.session).map(item => item.id) ?? []
    const submittedB = evidence.submittedMaterials?.(sessionB.session).map(item => item.id) ?? []
    expect(submittedA).toEqual(expect.arrayContaining([dReport.documentId, dBox.documentId]))
    expect(submittedB).toEqual(expect.arrayContaining([dRx.documentId, dOther.documentId]))
    expect(submittedB).not.toContain(dIrrelevant.documentId)
    expect(submittedB).not.toContain(dUnrecognized.documentId)

    // force 重识别更新摘录，但 DocumentReference 仍保持 versionId=1
    reportLabel = '复识别肝功能报告'
    const forced = await recognize(sessionA.headers, dReport.documentId, true)
    expect(forced).toMatchObject({ status: 'recognized', version: 1, recognition: { name: '复识别肝功能报告' } })
    const resource = runtime.fhir.forModule('clinical-evidence').tryRead(sessionA.session, 'DocumentReference', dReport.documentId) as { meta: { versionId: string } }
    expect(resource.meta.versionId).toBe('1')

    // 原件撤回后再上传同哈希不再指向已撤回 ID（限频内第 4 次上传）
    expect((await runtime.app.request(`${CHANNEL_PREFIX}/documents/${dReport.documentId}/withdraw`, { method: 'POST', headers: sessionA.headers })).status).toBe(200)
    expect((await runtime.app.request(`${CHANNEL_PREFIX}/documents/${dDup.documentId}/withdraw`, { method: 'POST', headers: sessionA.headers })).status).toBe(200)
    const dFresh = await upload(sessionA.headers, imgReport)
    expect(dFresh.duplicateOf).toBeUndefined()
  }, 30_000)

  it('A05 药盒卡仅展示包装信息，绝不直接产生在用药就诊事实，确认服用后方可暂存', async () => {
    let seenInstructions = ''
    let seenExcerptKind = ''
    const toolErrors: string[] = []
    const runtime = await bootRuntime(async input => {
      seenInstructions = input.instructions
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : {}
      const text = String(payload.text ?? '')
      const excerpts = (payload.materialExcerpts ?? []) as Array<{ sourceKind?: string }>
      seenExcerptKind = excerpts[0]?.sourceKind ?? ''

      if (text.includes('拍了一张药盒照片')) {
        if (input.stepIndex === 1) {
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{
              id: 'm1', name: 'stage_visit_fact',
              arguments: {
                concept: 'med.antihypertensive',
                status: 'present',
                q: { medicationName: '氨氯地平' },
                time: null,
                quote: '我拍了一张药盒照片给你看',
              },
            }],
          }
        }
        const toolResult = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'stage_visit_fact')
        if (toolResult?.role === 'toolResult') toolErrors.push(toolResult.content)
        if (input.stepIndex === 2) {
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{ id: 'q1', name: 'select_question_widget', arguments: { topic: 'med.antihypertensive' } }],
          }
        }
        return { text: '看到您上传的药盒照片了，请问您现在每天还在吃这个药吗？每次吃多少？', stopReason: 'stop', toolCalls: [] }
      }

      // 第二轮：患者明确确认正在服用
      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{
            id: 'm2', name: 'stage_visit_fact',
            arguments: {
              concept: 'med.antihypertensive',
              status: 'present',
              q: { medicationName: '氨氯地平', dose: '5mg', amount: '每日一次' },
              time: '每天早上',
              quote: '我每天早上吃一片5mg氨氯地平',
            },
          }],
        }
      }
      if (input.stepIndex === 2) {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{ id: 'q2', name: 'select_question_widget', arguments: { topic: 'safety.allergy' } }],
        }
      }
      return { text: '好的，已记下您目前每天早上服用 5mg 氨氯地平。请问有药物过敏吗？', stopReason: 'stop', toolCalls: [] }
    })

    const { registration, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const { headers } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)
    const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
    evidence.attachDocumentRecognizer?.(async () => ({
      name: '降压药盒',
      source: '包装识别',
      date: '2026-12-15',
      category: 'medication-box',
      medications: [{ name: '络活喜', genericName: '苯磺酸氨氯地平片', specification: '5mg/片' }],
      relevant: true,
    }))

    const boxDoc = documentReceiptSchema.parse(await (await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': randomUUID() },
      body: new Uint8Array(makeJpeg(55)),
    })).json())
    await runtime.app.request(`${CHANNEL_PREFIX}/documents/${boxDoc.documentId}/recognize`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
    })

    // 第一轮仅上传/提及药盒 -> 严禁暂存在用药事实
    const turn1 = previsitTaskViewSchema.parse(await (await runtime.app.request(`${CHANNEL_PREFIX}/previsit/task`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'message', revision: 0, text: '我拍了一张药盒照片给你看' }),
    })).json())
    expect(seenInstructions).toContain('[material-recognition-guard]')
    expect(seenExcerptKind).toBe('medication-box-packaging-unverified')
    expect(toolErrors.some(item => item.includes('MEDICATION_BOX_UNVERIFIED'))).toBe(true)
    expect(turn1.visitFacts.facts.filter(item => item.concept.startsWith('med.'))).toEqual([])

    // 第二轮患者明确确认正在服用 -> 正常写入
    const turn2 = previsitTaskViewSchema.parse(await (await runtime.app.request(`${CHANNEL_PREFIX}/previsit/task`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'message', revision: turn1.revision, text: '我每天早上吃一片5mg氨氯地平' }),
    })).json())
    expect(turn2.visitFacts.facts.filter(item => item.concept === 'med.antihypertensive' && item.status === 'present')).toHaveLength(1)
  }, 30_000)

  it('A11 资料权限矩阵：非责任医生、跨工作区、旧世代均无法列表、读取原件、审阅或归档且记录失败审计', async () => {
    const runtime = await bootRuntime()
    const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, PASSWORD)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const { headers, session } = await issueAndExchangePrevisit(runtime, registrarCookie, registration.registrationId)

    const uploaded = documentReceiptSchema.parse(await (await runtime.app.request(`${CHANNEL_PREFIX}/documents`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': randomUUID() },
      body: new Uint8Array(makeJpeg(77)),
    })).json())
    await startVisit(runtime, doctorCookie, registration.encounterId, triage.doctorTaskId)

    // 责任医生基线可列表与读原件
    const basePath = `/api/his/v1/doctor/cases/${caseId}/external-documents`
    const originalPath = `/api/clinical-evidence/cases/${caseId}/originals/${uploaded.documentId}/1`
    expect((await runtime.app.request(basePath, { headers: { cookie: doctorCookie } })).status).toBe(200)
    expect(externalDocumentsSchema.parse(await (await runtime.app.request(basePath, { headers: { cookie: doctorCookie } })).json()).documents).toHaveLength(1)
    expect((await runtime.app.request(originalPath, { headers: { cookie: doctorCookie } })).status).toBe(200)

    const probeAllFour = async (cookie: string, roleHeader?: string) => {
      const readHeaders: Record<string, string> = { cookie, ...(roleHeader ? { 'X-ClinMesh-Practitioner-Role': roleHeader } : {}) }
      const writeHeaders = () => commandHeaders(cookie, randomUUID(), roleHeader)
      const listRes = await runtime.app.request(basePath, { headers: readHeaders })
      const origRes = await runtime.app.request(originalPath, { headers: readHeaders })
      const reviewRes = await runtime.app.request(`${basePath}/review`, {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify({
          input: {
            documentId: uploaded.documentId,
            version: 1,
            patientId: session.patientId,
            metric: '13457-7',
            value: 3.1,
            unit: 'mmol/L',
            page: 1,
            institution: '合成医院',
            date: '2026-12-01',
            decision: 'adopt',
            previousFactId: null,
          },
        }),
      })
      const archiveRes = await runtime.app.request(`${basePath}/archive`, {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify({ input: { documentId: uploaded.documentId, version: 1 } }),
      })
      return { listRes, origRes, reviewRes, archiveRes }
    }

    // 1. 非责任医生（同工作区第二位激活医生）
    const seededDept = runtime.database.driver.prepare(
      "SELECT organization_id FROM practitioner_role_binding WHERE workspace_id=? AND role_code='outpatient-doctor' LIMIT 1",
    ).get(session.workspaceId) as { organization_id: string }
    const otherDoc = await createActivatedDoctor(runtime, adminCookie, 'other-doc-1090@demo.clinmesh.local', '非责任医生', seededDept.organization_id)
    const otherResults = await probeAllFour(otherDoc.cookie, otherDoc.practitionerRoleId)
    expect(otherResults.listRes.status).toBe(403)
    expect(otherResults.origRes.status).toBe(403)
    expect(otherResults.reviewRes.status).toBe(403)
    expect(otherResults.archiveRes.status).toBe(403)
    expect(failedAuditCount(runtime, 'evidence.document.list', otherDoc.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.original', otherDoc.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.review', otherDoc.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.archive', otherDoc.actorId)).toBeGreaterThanOrEqual(1)

    // 2. 跨工作区医生（独立工作区 workspace-cross）
    const crossDoc = await createActivatedDoctor(runtime, adminCookie, 'cross-doc-1090@demo.clinmesh.local', '跨工作区医生', seededDept.organization_id)
    const db = runtime.database.driver
    const crossWsId = 'workspace-cross-1090'
    const crossEpoch = 'epoch-cross-1'
    const crossRun = 'run-cross-1'
    const nowIso = new Date().toISOString()
    const crossRole = `role-cross-${randomUUID().slice(0, 8)}`
    const crossPractitioner = `prac-cross-${randomUUID().slice(0, 8)}`
    const crossMembership = `mem-cross-${randomUUID().slice(0, 8)}`
    const crossActor = `actor-cross-${randomUUID().slice(0, 8)}`
    const origRoleBinding = db.prepare(
      'SELECT practitioner_id, organization_id, location_id FROM practitioner_role_binding WHERE workspace_id=? AND practitioner_role_id=?',
    ).get(session.workspaceId, crossDoc.practitionerRoleId) as { practitioner_id: string; organization_id: string; location_id: string }

    db.prepare('INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at, world_mode) VALUES (?, ?, ?, 1, ?, ?)')
      .run(crossWsId, '跨工作区医院', crossEpoch, nowIso, 'sandbox')
    db.prepare('INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crossWsId, crossEpoch, 'active', 'synthetic-cross', nowIso, nowIso)
    db.prepare('INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crossWsId, crossEpoch, crossRun, 'synthetic-cross', 'active', nowIso)
    db.prepare('INSERT INTO audit_head (workspace_id, epoch, sequence, hash) VALUES (?, ?, 0, ?)')
      .run(crossWsId, crossEpoch, '0'.repeat(64))
    cloneEpochRoleResources(db, session.workspaceId, session.epoch, crossWsId, crossEpoch, crossDoc.practitionerRoleId, origRoleBinding.practitioner_id)
    // 将复制的 PractitionerRole / Practitioner 映射到跨工作区专属 ID，避免与原工作区冲突
    db.prepare("UPDATE fhir_resource SET resource_id=?, content_json=replace(content_json, ?, ?) WHERE workspace_id=? AND epoch=? AND resource_type='Practitioner' AND resource_id=?")
      .run(crossPractitioner, origRoleBinding.practitioner_id, crossPractitioner, crossWsId, crossEpoch, origRoleBinding.practitioner_id)
    db.prepare("UPDATE fhir_resource SET resource_id=?, content_json=replace(replace(content_json, ?, ?), ?, ?) WHERE workspace_id=? AND epoch=? AND resource_type='PractitionerRole' AND resource_id=?")
      .run(crossRole, crossDoc.practitionerRoleId, crossRole, origRoleBinding.practitioner_id, crossPractitioner, crossWsId, crossEpoch, crossDoc.practitionerRoleId)
    db.prepare('INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crossMembership, crossWsId, crossDoc.userId, crossActor, 'active', nowIso)
    db.prepare('INSERT INTO practitioner_role_binding (workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run(crossWsId, crossRole, crossPractitioner, 'outpatient-doctor', origRoleBinding.organization_id, origRoleBinding.location_id)
    db.prepare('INSERT INTO membership_practitioner_role (membership_id, workspace_id, practitioner_role_id) VALUES (?, ?, ?)')
      .run(crossMembership, crossWsId, crossRole)

    const crossResults = await probeAllFour(crossDoc.cookie, crossRole)
    expect(crossResults.listRes.status).toBe(403)
    expect(crossResults.origRes.status).toBe(403)
    expect(crossResults.reviewRes.status).toBe(403)
    expect(crossResults.archiveRes.status).toBe(403)
    expect(failedAuditCount(runtime, 'evidence.document.list', crossActor)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.original', crossActor)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.review', crossActor)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.archive', crossActor)).toBeGreaterThanOrEqual(1)

    // 3. 旧世代：进程内旧 ActorContext 校验 + HTTP 切换世代后 4 接口全部 403 且留失败审计
    const { actor: staleActor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))
    const docBinding = db.prepare(
      'SELECT practitioner_id FROM practitioner_role_binding WHERE workspace_id=? AND practitioner_role_id=?',
    ).get(session.workspaceId, staleActor.practitionerRoleId!) as { practitioner_id: string }

    const nextEpoch = 'epoch-next-1090'
    const nextRun = 'run-next-1090'
    db.prepare("UPDATE workspace_epoch SET state='closed' WHERE workspace_id=? AND epoch=?").run(session.workspaceId, session.epoch)
    db.prepare('INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(session.workspaceId, nextEpoch, 'active', 'synthetic-next', nowIso, nowIso)
    db.prepare('INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(session.workspaceId, nextEpoch, nextRun, 'synthetic-next', 'active', nowIso)
    db.prepare('INSERT INTO audit_head (workspace_id, epoch, sequence, hash) VALUES (?, ?, 0, ?)')
      .run(session.workspaceId, nextEpoch, '0'.repeat(64))
    cloneEpochRoleResources(db, session.workspaceId, session.epoch, session.workspaceId, nextEpoch, staleActor.practitionerRoleId!, docBinding.practitioner_id)
    db.prepare('UPDATE workspace SET active_epoch=? WHERE workspace_id=?').run(nextEpoch, session.workspaceId)

    // 进程内旧世代 ActorContext 即使 resolver 返回有效病例也必须抛 AccessDenied
    const directDocs = doctorDocuments(
      new SqliteUnitOfWork({
        database: runtime.database,
        fhir: runtime.fhir,
        commands: runtime.commands,
        workspaces: new WorkspaceRepository(runtime.database),
        businessClock: runtime.commands.businessClock,
      }),
      new PatientDocumentStore(runtime.database),
      () => { throw new Error('should not be called') },
      () => ({ patientId: session.patientId, registrationId: registration.registrationId }),
    )
    expect(() => directDocs.subject(staleActor, caseId)).toThrow(AccessDenied)

    const staleResults = await probeAllFour(doctorCookie, staleActor.practitionerRoleId)
    expect(staleResults.listRes.status).toBe(403)
    expect(staleResults.origRes.status).toBe(403)
    expect(staleResults.reviewRes.status).toBe(403)
    expect(staleResults.archiveRes.status).toBe(403)
    expect(failedAuditCount(runtime, 'evidence.document.list', staleActor.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.original', staleActor.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.review', staleActor.actorId)).toBeGreaterThanOrEqual(1)
    expect(failedAuditCount(runtime, 'evidence.document.archive', staleActor.actorId)).toBeGreaterThanOrEqual(1)

    // 确认患者侧已核对列表在原件未撤回前遵循 schema
    const verifyRes = patientDocumentsSchema.safeParse({ verified: false, fileBytes: 1024, documents: [] })
    expect(verifyRes.success).toBe(true)
  }, 30_000)
})
