import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  createPatientResponseSchema,
  directIntakeResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  registrationCatalogSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationCatalogSchema, inpatientInvestigationResponseSchema } from '@clinmesh/contracts/inpatient-investigations'
import { ambientSessionSchema } from '@clinmesh/contracts/voice'
import { z } from 'zod'
import { createReferenceExternalClinicalWriteAdapter } from '../../server/src/adapters/index.ts'
import { AuditQuery, EXTERNAL_CLINICAL_WRITE_PORT } from '../../server/src/kernel/index.ts'
import { AmbientRepository } from '../../server/src/modules/voice/infra/ambient-repository.ts'
import type { ClinMeshSliceRuntime } from '../../server/src/runtime.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { startConsultationCase, StubSyntheaProvider, persona } from '../../server/tests/fixtures/consultation.ts'
import { structuredClinicalDocument } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { createClinMeshRuntimeWithTestRoleClient } from '../../server/tests/fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from '../../server/tests/fixtures/test-runtime.ts'
import { expect, test } from './fixtures.ts'
import { reviewInpatientChangeset } from './inpatient-changeset.fixture.ts'
import { selectInpatientStage } from './inpatient-ui.ts'
import {
  openInpatientInvestigationSelection,
  prepareInpatientInvestigationActions,
} from './investigation-actions-batch.journey.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

test.describe.configure({ mode: 'default' })

async function startExternalWriteBrowserServer(webRoot: string) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w327-ext-e2e-'))
  const adapter = createReferenceExternalClinicalWriteAdapter()
  const password = `Synthetic-${randomUUID()}-Aa1!`
  let runtime: ClinMeshSliceRuntime | undefined
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => runtime?.app.fetch(request) ?? new Response('Starting', { status: 503 }),
  })
  const close = async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined ? resolve() : reject(error)))
        if ('closeAllConnections' in server) server.closeAllConnections()
      })
    } finally {
      try { await runtime?.close() }
      finally { await rm(directory, { recursive: true, force: true }) }
    }
  }
  try {
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing external browser server address')
    const origin = `http://127.0.0.1:${address.port}`
    runtime = await createClinMeshRuntimeWithTestRoleClient({
      authBaseUrl: origin,
      authSecret: randomUUID() + randomUUID(),
      cursorSecret: randomUUID() + randomUUID(),
      databasePath: join(directory, 'his.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: [origin],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      webRoot,
      dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'waived',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'outpatient', 'clinical-evidence', 'cds', 'clinical-proposal'],
        externalPorts: [{ token: EXTERNAL_CLINICAL_WRITE_PORT, implementation: adapter, providerModuleId: 'external' }],
      },
    }) as ClinMeshSliceRuntime
    return { origin, password, runtime, adapter, close }
  } catch (error) {
    await close()
    throw error
  }
}

test('AC2：外部写端口完成后退回与取消更正提示刷新保留、无重签放弃且可正常完诊无重复执行', async ({ page, webRoot }) => {
  const ext = await startExternalWriteBrowserServer(webRoot)
  try {
    let submitCount = 0
    const origSubmit = ext.adapter.submitCommand.bind(ext.adapter)
    ext.adapter.submitCommand = async (...args) => {
      submitCount += 1
      return origSubmit(...args)
    }

    const loginApi = async (email: string) => {
      const res = await ext.runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ext.origin },
        body: JSON.stringify({ email, password: ext.password }),
      })
      expect(res.status).toBe(200)
      return res.headers.get('set-cookie')!.split(';', 1)[0]!
    }
    const postApi = async (cookie: string, path: string, body: unknown) => ext.runtime.app.request(path, {
      method: 'POST',
      headers: {
        cookie,
        origin: ext.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(body),
    })

    const registrarCookie = await loginApi('registrar@demo.clinmesh.local')
    const doctorCookie = await loginApi('doctor@demo.clinmesh.local')

    const patientRes = await postApi(registrarCookie, '/api/his/v1/patients', {
      expectedVersions: {},
      input: {
        birthDate: '1986-04-12',
        gender: 'male',
        identifier: `W327-EXT-${randomUUID()}`,
        name: '外部更正提示患者',
      },
    })
    expect(patientRes.status, await patientRes.clone().text()).toBe(200)
    const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

    const catalog = registrationCatalogSchema.parse(
      await (await ext.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrarCookie } })).json(),
    )
    const intakeRes = await postApi(doctorCookie, '/api/his/v1/outpatient/cases/actions/direct-intake', {
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: catalog.departments[0]!.id,
        locationId: catalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
        intakeSource: 'direct-intake',
        initialStatus: 'first-visit',
      },
    })
    expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
    const encounter = directIntakeResponseSchema.parse(await intakeRes.json()).data

    // 签批病历、诊断与外部处方组（1 次 submitCommand）
    const fields = {
      chiefComplaint: structuredClinicalDocument.chiefComplaint,
      presentIllness: structuredClinicalDocument.historyOfPresentIllness,
      physicalExamination: structuredClinicalDocument.physicalExamination,
      assessment: structuredClinicalDocument.assessment,
      disposition: structuredClinicalDocument.disposition,
      followUp: structuredClinicalDocument.followUp,
    }
    const editedRes = await postApi(doctorCookie, '/api/his/v1/clinical-changesets/actions/edit', {
      input: {
        subjectKind: 'outpatient',
        subjectId: encounter.caseId,
        expectedRev: 0,
        edits: [
          { groupKind: 'clinical-note', operations: Object.entries(fields).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
          { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
          { groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } }] },
        ],
      },
    })
    expect(editedRes.status, await editedRes.clone().text()).toBe(200)
    const draft = editClinicalChangesetResponseSchema.parse(await editedRes.json()).data.changeset
    const previewRes = await postApi(doctorCookie, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: draft.rev, selectedGroupIds: draft.groups.map(g => g.groupId) },
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    const signRes = await postApi(doctorCookie, '/api/his/v1/clinical-changesets/actions/sign', {
      input: {
        subjectKind: 'outpatient',
        subjectId: encounter.caseId,
        expectedRev: preview.rev,
        selectedGroupIds: preview.selectedGroupIds,
        previewDigest: preview.payloadDigest,
        expectedVersions: preview.expectedVersions,
      },
    })
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data
    const rxGroup = signed.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(submitCount).toBe(1)

    // 外部推进 completed -> 推送更高序号退回更正与取消更正
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const ingest = (raw: unknown) => ext.runtime.inboundReliability.ingestRawMessage({
      ...scope,
      portKey: 'external-clinical-write',
      sourceSystem: 'reference-hospital-clinical-write',
      rawPayload: JSON.stringify(raw),
    })
    const key = rxGroup.executionIdempotencyKey!
    const completed = ext.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
    const returned = ext.adapter.returnSubmission(key, { returnReason: '已发药后核实剂量更正', returnedBy: '医院药房', stateSequence: 5 })
    const cancelled = ext.adapter.transitionDownstreamStatus(key, { status: 'cancelled', reason: '发药完成后单据作废更正', stateSequence: 6, updatedAt: '2026-08-24T06:00:00.000Z' })
    expect((await ingest(completed.envelope)).outcome).toBe('accepted')
    expect((await ingest(returned.envelope)).outcome).toBe('accepted')
    expect((await ingest(cancelled.envelope)).outcome).toBe('accepted')

    // 浏览器真实入口核验
    await page.goto(`${ext.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(ext.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await page.getByRole('button', { name: `选择病例 ${patient.name}`, exact: true }).click()
    await openWorkspaceTab(page, '处方')

    const panel = page.locator('[data-downstream-returns]')
    await expect(panel).toContainText('已完成 · 退回更正')
    await expect(panel).toContainText('医院系统 · 医院药房')
    await expect(panel).toContainText('已发药后核实剂量更正')
    await expect(panel).toContainText('已完成 · 取消更正')
    await expect(panel).toContainText('发药完成后单据作废更正')
    await expect(panel.getByRole('button', { name: '修改后重签' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '放弃本组' })).toHaveCount(0)

    // 刷新页面后更正提示仍原位可见，无重签或放弃入口
    await page.reload()
    await openWorkspaceTab(page, '处方')
    await expect(panel).toContainText('已完成 · 退回更正')
    await expect(panel).toContainText('已发药后核实剂量更正')
    await expect(panel).toContainText('已完成 · 取消更正')
    await expect(panel.getByRole('button')).toHaveCount(0)

    // 完诊仍被允许，且外部提交始终无重复执行
    const completionRes = await ext.runtime.app.request(`/api/his/v1/encounters/${encounter.encounterId}/completion`, {
      headers: { cookie: doctorCookie },
    })
    expect(encounterCompletionPreviewSchema.parse(await completionRes.json()).canComplete).toBe(true)
    expect(submitCount).toBe(1)
  } finally {
    await ext.close()
  }
})

test('AC2：门诊手写、普通与听写建议共存部分采纳，双次刷新恢复并校验事实核验与审计/Provenance', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'],
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() { return { content: JSON.stringify(persona), model: 'synthetic' } } },
  })
  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin)
    const subjectId = started.outpatientCaseId

    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await openWorkspaceTab(page, '病历')

    const doctorSession = sessionContextSchema.parse(await (await page.request.get(`${server.origin}/api/auth/context`)).json())
    const roleId = doctorSession.actor.practitionerRoleId!
    const adminSignIn = await server.runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server.origin },
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: server.password }),
    })
    const adminCookie = adminSignIn.headers.get('set-cookie')!.split(';', 1)[0]!
    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: server.origin,
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    })

    async function mintAgent(name: string) {
      const client = await server.runtime.identity.createAgentClient(adminHeaders, { name }, randomUUID())
      const grant = await server.runtime.identity.createAgentGrant(adminHeaders, {
        agentClientId: client.agentClientId,
        operationIds: ['clinical-changeset.propose', 'clinical-changeset.read'],
        practitionerRoleId: roleId,
        purpose: 'assist',
        ttlSeconds: 3_600,
      }, randomUUID())
      return { actorId: client.actorId, token: grant.token }
    }

    const agentA = await mintAgent(`e2e-normal-adopted-${randomUUID().slice(0, 6)}`)
    const agentB = await mintAgent(`e2e-normal-unadopted-${randomUUID().slice(0, 6)}`)
    const agentC = await mintAgent(`e2e-ambient-adopted-${randomUUID().slice(0, 6)}`)
    const agentD = await mintAgent(`e2e-exam-unadopted-${randomUUID().slice(0, 6)}`)

    // 启动听写会话并写入普通听写（seq=1）与口述查体（seq=0, examLane=true）
    const startAmb = await page.request.post(`${server.origin}/api/his/v1/voice/ambient-scribe/start`, {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) },
      data: { input: { caseId: subjectId, revision: 0 } },
    })
    expect(startAmb.status(), await startAmb.text()).toBe(200)
    const { sessionId } = z.object({ data: ambientSessionSchema }).parse(await startAmb.json()).data
    const streamId = randomUUID()
    const ambRepo = new AmbientRepository(server.runtime.database.driver)
    const hpiQuote = '近三天活动后胸闷伴气短，休息可缓解。'
    const examQuote = '双肺呼吸音清，未闻及啰音。'
    ambRepo.saveSegment(['workspace-demo', 'epoch-1', sessionId], streamId, {
      id: '0', finalized: true, text: examQuote, timing: { status: 'known', startMs: 0, endMs: 1200 },
    }, true, '2026-08-24T01:00:00.000Z')
    ambRepo.saveSegment(['workspace-demo', 'epoch-1', sessionId], streamId, {
      id: '1', finalized: true, text: hpiQuote, timing: { status: 'known', startMs: 1300, endMs: 2600 },
    }, false, '2026-08-24T01:00:01.300Z')

    // 医生手写基础病历字段
    const editRes = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/edit`, {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) },
      data: {
        input: {
          subjectKind: 'outpatient',
          subjectId,
          expectedRev: 0,
          edits: [{
            groupKind: 'clinical-note',
            operations: [
              { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '医生手写主诉：胸闷 3 天。' },
              { kind: 'set', fieldPath: 'clinicalNote.allergyHistory', value: '否认药物过敏。' },
              { kind: 'set', fieldPath: 'clinicalNote.menstrualHistory', value: '月经规律。' },
              { kind: 'set', fieldPath: 'clinicalNote.obstetricHistory', value: 'G1P1。' },
              { kind: 'set', fieldPath: 'clinicalNote.physicalExamination', value: 'T 36.5 °C，P 82 次/分，BP 130/80 mmHg。' },
              { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '医生手写评估：待排除心绞痛。' },
              { kind: 'set', fieldPath: 'clinicalNote.disposition', value: '完善心电图及肌钙蛋白。' },
              { kind: 'set', fieldPath: 'clinicalNote.followUp', value: '不适随诊。' },
            ],
          }],
        },
      },
    })
    expect(editRes.status(), await editRes.text()).toBe(200)
    let cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteGroupId = cs.groups[0]!.groupId

    async function proposeAs(token: string, entries: unknown[]) {
      const res = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
        headers: { origin: server.origin, 'idempotency-key': randomUUID(), authorization: `Bearer ${token}` },
        data: { input: { subjectKind: 'outpatient', subjectId, expectedRev: cs.rev, turnId: randomUUID(), proposals: [{ groupId: noteGroupId, groupKind: 'clinical-note', entries }] } },
      })
      expect(res.status(), await res.text()).toBe(200)
      cs = proposeClinicalChangesetResponseSchema.parse(await res.json()).data.changeset
    }

    await proposeAs(agentA.token, [{ draftId: 'e2e-normal-past', fieldPath: 'clinicalNote.pastHistory', operation: 'set', value: '普通建议既往史：高血压 5 年。' }])
    await proposeAs(agentB.token, [{ draftId: 'e2e-normal-family', fieldPath: 'clinicalNote.familyHistory', operation: 'set', value: '未采纳家族史：父有冠心病。' }])
    await proposeAs(agentC.token, [{ draftId: 'e2e-ambient-hpi', fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: hpiQuote, ambientSource: { sessionId, streamId, seq: 1, startMs: 1300, endMs: 2600 } }])
    await proposeAs(agentD.token, [{ draftId: 'e2e-ambient-exam', fieldPath: 'clinicalNote.physicalExamination', operation: 'set', value: examQuote, ambientSource: { sessionId, streamId, seq: 0, startMs: 0, endMs: 1200 } }])

    // 刷新加载三源共存状态，在真实界面仅采纳普通既往史（Agent A）与普通听写现病史（Agent C）
    await page.reload()
    await openWorkspaceTab(page, '病历')

    // 既往史已有基线，普通建议以补充建议方式展示 -> 直接比对并点击「替换」采纳 Agent A
    await expect(page.locator('[data-changeset-field="clinicalNote.pastHistory"]')).toHaveAttribute('data-changeset-draft-mode', 'suggestion')
    await expect(page.getByTestId('draft-suggestion-strip-clinicalNote.pastHistory')).toContainText('普通建议既往史：高血压 5 年。')
    await page.locator('[data-changeset-field="clinicalNote.pastHistory"]').getByRole('button', { name: '替换', exact: true }).click()
    await expect(page.getByTestId('draft-suggestion-strip-clinicalNote.pastHistory')).toHaveCount(0)

    // 现病史为分诊预填槽位，听写建议以填空草稿方式展示 -> 点击「采纳」采纳 Agent C
    const hpiContainer = page.locator('[data-changeset-field="clinicalNote.presentIllness"]')
    await expect(hpiContainer).toHaveAttribute('data-changeset-draft-mode', 'fill')
    await hpiContainer.hover()
    await hpiContainer.getByRole('button', { name: '采纳', exact: true }).click()
    await expect(hpiContainer).not.toHaveAttribute('data-changeset-draft-mode', 'fill')

    // 签批前第一次刷新：手写 + 已采纳锁定 + 未采纳普通家族史 + 未采纳口述查体建议全部恢复
    await page.reload()
    await openWorkspaceTab(page, '病历')
    await expect(page.getByLabel('主诉', { exact: true })).toHaveValue('医生手写主诉：胸闷 3 天。')
    await expect(page.getByLabel('既往史', { exact: true })).toHaveValue('普通建议既往史：高血压 5 年。')
    await expect(page.getByLabel('现病史', { exact: true })).toHaveValue(hpiQuote)
    await expect(page.locator('[data-changeset-field="clinicalNote.familyHistory"]')).toHaveAttribute('data-changeset-draft-mode', 'fill')
    await expect(page.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination')).toBeVisible()

    // 签批（确认汇总提示仍有 2 条未处理草稿）
    await page.getByRole('button', { name: '核对门诊病历', exact: true }).click()
    const confirm = page.getByRole('alertdialog', { name: '签署前核对' }).getByRole('button', { name: '签署门诊病历', exact: true })
    await expect(page.getByText('另有 2 条未处理草稿', { exact: false })).toBeVisible()
    const signResponse = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/sign') && r.request().method() === 'POST')
    await confirm.click()
    const signed = signClinicalChangesetResponseSchema.parse(await (await signResponse).json()).data
    expect(signed.outcome).toBe('committed')

    // 签批后第二次刷新：已签病历不含未采纳内容，剩余普通与口述查体草稿完整恢复
    await page.reload()
    await openWorkspaceTab(page, '病历')
    await expect(page.locator('[data-changeset-field="clinicalNote.familyHistory"]')).toHaveAttribute('data-changeset-draft-mode', 'fill')
    await expect(page.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination')).toBeVisible()

    const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${subjectId}`)).json())
    expect(detail.clinicalDocument?.signed).toHaveLength(1)
    expect(detail.clinicalDocument?.signed[0]?.content.historyOfPresentIllness).toBe(hpiQuote)
    expect(detail.clinicalDocument?.signed[0]?.content.priorMedicalHistory).toBe('普通建议既往史：高血压 5 年。')
    expect(detail.clinicalDocument?.signed[0]?.content.familyHistory).toBeUndefined()
    expect(detail.clinicalDocument?.signed[0]?.content.physicalExamination).toBe('T 36.5 °C，P 82 次/分，BP 130/80 mmHg。')

    // 事实核验、FHIR AuditEvent 与 FHIR Provenance 仅关联 Agent A 与 Agent C
    const ledger = clinicalFactLedgerSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/outpatient/cases/${subjectId}/clinical-fact-ledger`)).json())
    expect(ledger.facts.filter(f => f.provenance.sourceSystemId === 'clinmesh-ambient-scribe' && f.eligibleForScoringAndRedLine).map(f => f.provenance.recordId))
      .toEqual([`AmbientScribeSegment/${sessionId}:1`])

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const audits = new AuditQuery(server.runtime.database).list(scope).filter(e => e.operation === 'clinical-changeset.draft-adopted')
    const auditEventsText = JSON.stringify(audits.map(a => fhirResourceSchema.parse(server.runtime.fhir.read(scope, 'AuditEvent', a.auditId))))
    expect(auditEventsText).toContain(agentA.actorId)
    expect(auditEventsText).toContain(agentC.actorId)
    expect(auditEventsText).not.toContain(agentB.actorId)
    expect(auditEventsText).not.toContain(agentD.actorId)

    const provenanceId = (signed.groups[0]?.receipt?.data as { provenanceId?: string } | undefined)?.provenanceId
    expect(provenanceId).toBeTruthy()
    const provText = JSON.stringify(fhirResourceSchema.parse(server.runtime.fhir.read(scope, 'Provenance', provenanceId!)).agent ?? [])
    expect(provText).toContain(agentA.actorId)
    expect(provText).toContain(agentC.actorId)
    expect(provText).not.toContain(agentB.actorId)
    expect(provText).not.toContain(agentD.actorId)
  } finally {
    await server.close()
  }
})

test('AC3：住院真实双页签同修订预演漂移拒绝旧摘要、清除确认与放行理由，刷新仅恢复有效问题', async ({ page, browserApp }) => {
  const loginApi = async (email: string) => {
    const res = await browserApp.runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: browserApp.origin },
      body: JSON.stringify({ email, password: browserApp.password }),
    })
    expect(res.status).toBe(200)
    return res.headers.get('set-cookie')!.split(';', 1)[0]!
  }
  const postApi = async (cookie: string, roleId: string, path: string, body: unknown) => browserApp.runtime.app.request(path, {
    method: 'POST',
    headers: {
      cookie,
      origin: browserApp.origin,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      'x-clinmesh-practitioner-role': roleId,
    },
    body: JSON.stringify(body),
  })

  const registrarCookie = await loginApi('registrar@demo.clinmesh.local')
  const nurseCookie = await loginApi('ward-nurse@demo.clinmesh.local')
  const doctorCookie = await loginApi('inpatient-doctor@demo.clinmesh.local')

  const patientRes = await postApi(registrarCookie, 'practitioner-role-registrar', '/api/his/v1/patients', {
    expectedVersions: {},
    input: { name: '住院双页签漂移患者', gender: 'female', birthDate: '1978-05-01', identifier: `SYN-DUAL-${randomUUID()}` },
  })
  expect(patientRes.status).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient
  const patientFhir = fhirResourceSchema.parse(await (await browserApp.runtime.app.request(`/fhir/R5/Patient/${patient.id}`, {
    headers: { cookie: registrarCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-registrar' },
  })).json())

  const admitRes = await postApi(registrarCookie, 'practitioner-role-registrar', '/api/his/v1/inpatient/admissions', {
    input: { expectedEpoch: 'epoch-1', patientId: patientFhir.id, patientVersion: patientFhir.meta!.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000 },
  })
  const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
  const receiveRes = await postApi(nurseCookie, 'practitioner-role-ward-nurse', `/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
    input: { encounterVersion: registered.versionId, bedId: 'bed-general-1' },
  })
  const admitted = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

  // 确认 2 型糖尿病诊断，随后在同修订创建 2 组住院医嘱（第 1 组二甲双胍触发缺肌酐软提示，第 2 组诊疗服务）
  const diagRes = await postApi(doctorCookie, 'practitioner-role-inpatient-doctor', `/api/his/v1/inpatient/admissions/${admitted.id}/diagnoses/confirm`, {
    input: { encounterVersion: admitted.versionId, expectedRevision: 0, entries: [{ catalogItemId: 'diagnosis-type-2-diabetes-hyperglycemia', role: 'primary', admissionCondition: '1' }] },
  })
  expect(diagRes.status, await diagRes.clone().text()).toBe(200)

  const catalog = inpatientFullCatalogSchema.parse(await (await browserApp.runtime.app.request('/api/his/v1/inpatient/clinical-catalog', {
    headers: { cookie: doctorCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-inpatient-doctor' },
  })).json())
  const metformin = catalog.medications.find(m => m.id === 'medication-metformin')!
  const service = catalog.services[0]!
  const metDose = metformin.doses[0]!
  const editRes = await postApi(doctorCookie, 'practitioner-role-inpatient-doctor', '/api/his/v1/clinical-changesets/actions/edit', {
    input: {
      subjectKind: 'inpatient',
      subjectId: admitted.id,
      expectedRev: 0,
      edits: [
        {
          groupId: 'ip-metformin',
          groupKind: 'inpatient-order',
          orderAction: 'issue',
          action: 'patch',
          operations: [
            { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'medication' },
            { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'temporary' },
            { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: metformin.id },
            { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: metformin.version },
            { kind: 'set', fieldPath: 'inpatientOrder.doseText', value: metDose.doseText },
            { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: metDose.quantity },
            { kind: 'set', fieldPath: 'inpatientOrder.frequencyCode', value: 'ONCE' },
            { kind: 'set', fieldPath: 'inpatientOrder.routeCode', value: metformin.defaultRouteCode ?? 'PO' },
          ],
        },
        {
          groupId: 'ip-service',
          groupKind: 'inpatient-order',
          orderAction: 'issue',
          action: 'patch',
          operations: [
            { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'service' },
            { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'temporary' },
            { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: service.id },
            { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: service.version },
            { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 1 },
          ],
        },
      ],
    },
  })
  expect(editRes.status, await editRes.clone().text()).toBe(200)
  const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset

  // 窗口 A 登录进入住院工作台，预演双组打开汇总确认弹窗并填写软提示放行说明（暂不提交）
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByLabel('账户邮箱').fill('inpatient-doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: `查看${patient.name}`, exact: true }).click()

  const reviewA = await reviewInpatientChangeset(page, 2)
  await expect(reviewA.summary).toBeVisible()
  await reviewA.summary.getByRole('combobox', { name: '临床放行原因', exact: true }).click()
  await page.getByRole('option', { name: '已核实院外检查结果', exact: true }).click()
  await reviewA.summary.getByRole('textbox', { name: '临床放行说明', exact: true }).fill('窗口A旧预演放行理由')
  await expect(reviewA.confirm).toBeEnabled()

  // 窗口 B 在同一修订 rev 下预演另一组子集 [ip-service]（生成新摘要 D2 覆盖服务端 lastPreview）
  const tabB = await page.context().newPage()
  try {
    await tabB.goto(`${browserApp.origin}/inpatient`)
    await tabB.getByRole('button', { name: `查看${patient.name}`, exact: true }).click()
    const previewBRes = await postApi(doctorCookie, 'practitioner-role-inpatient-doctor', '/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { subjectKind: 'inpatient', subjectId: admitted.id, expectedRev: cs.rev, selectedGroupIds: ['ip-service'] },
    })
    expect(previewBRes.status).toBe(200)
    const previewB = previewClinicalChangesetSignResponseSchema.parse(await previewBRes.json())
    expect(previewB.rev).toBe(cs.rev)

    // 窗口 A 直接提交旧摘要（不刷新）-> 服务端真实返回 409 CHANGESET_PREVIEW_STALE，前端关闭确认弹窗、清除理由并零医嘱写入
    const staleSign = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/sign') && r.request().method() === 'POST')
    await reviewA.confirm.click()
    expect((await staleSign).status()).toBe(409)
    await expect(reviewA.summary).toHaveCount(0)
    await expect(page.getByLabel('临床放行说明', { exact: true })).toHaveCount(0)
    await expect(page.locator('[data-changeset-sign-bar="true"]').getByRole('alert')).toContainText(/预演|重新预演|已变化/)

    const clinicalAfterStale = inpatientFullClinicalSchema.parse(await (await browserApp.runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admitted.id}/clinical`,
      { headers: { cookie: doctorCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-inpatient-doctor' } },
    )).json())
    expect(clinicalAfterStale.orders).toEqual([])

    // 再次预演含二甲双胍的双组后刷新页面 -> 仅恢复左下紧凑提示胶囊与浮层问题展示，绝不恢复确认弹窗或旧放行说明
    const freshReview = await reviewInpatientChangeset(page, 2)
    await expect(freshReview.summary.getByRole('textbox', { name: '临床放行说明', exact: true })).toHaveValue('')
    await page.reload()
    await page.getByRole('button', { name: `查看${patient.name}`, exact: true }).click()
    const blockerPill = page.locator('[data-changeset-blocker-pill="true"]')
    await expect(blockerPill).toBeVisible()
    await blockerPill.click()
    await expect(page.locator('[data-changeset-group-selector="true"]')).toContainText('肌酐')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '确认签批', exact: true })).toHaveCount(0)
    await expect(page.getByLabel('临床放行说明', { exact: true })).toHaveCount(0)
  } finally {
    await tabB.close()
  }
})

test('AC3：住院批量检查切换患者清空多选，第二项丢响应停止且刷新按原回执恢复不重复执行', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, false, { includeCbc: true })
  try {
    const first = await prepareInpatientInvestigationActions(page, app)
    // 为第一位患者补开第 3 项检验申请（血常规），以便验证第 2 项丢响应停止第 3 项
    const invCatalog = inpatientInvestigationCatalogSchema.parse(
      await (await page.request.get(`${app.origin}/api/his/v1/inpatient/investigation-catalog`)).json(),
    )
    const cbc = invCatalog.items.find(item => item.kind === 'laboratory' && item.display.includes('血常规'))
    expect(cbc).toBeDefined()
    const firstClinical = inpatientFullClinicalSchema.parse(
      await (await page.request.get(`${app.origin}${first.path}/clinical`)).json(),
    )
    const issueThird = await page.request.post(`${app.origin}${first.path}/investigations/issue`, {
      headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, app.origin)) },
      data: {
        input: {
          encounterVersion: firstClinical.encounterVersion,
          catalogVersion: cbc!.version,
          selection: { kind: 'laboratory', catalogItemId: cbc!.id, indicationCode: cbc!.kind === 'laboratory' ? cbc!.indicationCodes[0] : '' },
        },
      },
    })
    expect(issueThird.status(), await issueThird.text()).toBe(200)
    inpatientInvestigationResponseSchema.parse(await issueThird.json())

    // 创建第二位住院患者用于验证切换患者清空多选
    const loginApi = async (email: string) => {
      const res = await app.runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({ email, password: app.password }),
      })
      expect(res.status).toBe(200)
      return res.headers.get('set-cookie')!.split(';', 1)[0]!
    }
    const registrarCookie = await loginApi('registrar@demo.clinmesh.local')
    const nurseCookie = await loginApi('ward-nurse@demo.clinmesh.local')
    const secondPatientRes = await app.runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin: app.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-registrar',
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '切换清空多选乙患者', gender: 'male', birthDate: '1981-02-03', identifier: `SYN-SW-${randomUUID()}` },
      }),
    })
    expect(secondPatientRes.status).toBe(200)
    const secondPatient = createPatientResponseSchema.parse(await secondPatientRes.json()).data.patient
    const secondFhir = fhirResourceSchema.parse(await (await app.runtime.app.request(`/fhir/R5/Patient/${secondPatient.id}`, {
      headers: { cookie: registrarCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-registrar' },
    })).json())
    const secondAdmitRes = await app.runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin: app.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-registrar',
      },
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: secondFhir.id,
          patientVersion: secondFhir.meta!.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(secondAdmitRes.status).toBe(200)
    const secondRegistered = inpatientCommandResponseSchema.parse(await secondAdmitRes.json()).data.admission
    const secondReceiveRes = await app.runtime.app.request(`/api/his/v1/inpatient/admissions/${secondRegistered.id}/receive`, {
      method: 'POST',
      headers: {
        cookie: nurseCookie,
        origin: app.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-ward-nurse',
      },
      body: JSON.stringify({ input: { encounterVersion: secondRegistered.versionId, bedId: 'bed-general-2' } }),
    })
    expect(secondReceiveRes.status).toBe(200)
    const secondAdmission = inpatientCommandResponseSchema.parse(await secondReceiveRes.json()).data.admission

    await page.goto(`${app.origin}/inpatient`)
    await page.getByRole('button', { name: `查看${first.admission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    const batch = page.getByRole('region', { name: '检查申请', exact: true })
    const actions = batch.getByRole('region', { name: '集中取消申请操作', exact: true })

    // 1. 进入多选勾选 2 项 -> 切换到另一患者再切回，验证多选与操作条彻底清空
    await openInpatientInvestigationSelection(page, 'cancel')
    const checkboxes = batch.getByRole('checkbox')
    await expect(checkboxes).toHaveCount(3)
    await checkboxes.nth(0).check()
    await checkboxes.nth(1).check()
    await expect(actions).toContainText('已选 2 项')

    await page.getByRole('button', { name: `查看${secondAdmission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    await expect(actions).toHaveCount(0)
    await page.getByRole('button', { name: `查看${first.admission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    await expect(batch.getByRole('checkbox')).toHaveCount(0)
    await expect(actions).toHaveCount(0)

    // 2. 全选 3 项并确认取消，拦截第 2 项真实提交（200）后丢响应，验证停止第 3 项并刷新按原回执恢复不重复执行
    const cancelPosts: Array<{ key: string; url: string }> = []
    const receiptGets: string[] = []
    await page.route(new RegExp(`${first.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/investigations/cancel$`), async route => {
      cancelPosts.push({ key: route.request().headers()['idempotency-key']!, url: route.request().url() })
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      if (cancelPosts.length === 2) {
        await route.abort('failed')
      } else {
        await route.fulfill({ response })
      }
    })
    await page.route(/\/api\/his\/v1\/command-receipts\?/, async route => {
      receiptGets.push(route.request().url())
      await route.continue()
    })

    await openInpatientInvestigationSelection(page, 'cancel')
    await batch.getByRole('button', { name: '全选本页可取消申请', exact: true }).click()
    await expect(actions).toContainText('已选 3 项')
    await actions.getByRole('button', { name: '集中取消申请', exact: true }).click()
    const confirmDialog = page.getByRole('dialog', { name: '集中取消检查申请', exact: true })
    await confirmDialog.getByRole('button', { name: '确认取消申请', exact: true }).click()

    await expect(batch.getByRole('button', { name: '恢复原取消申请', exact: true })).toBeEnabled()
    expect(cancelPosts).toHaveLength(2)

    // 刷新后点击「恢复原取消申请」：按原幂等键查回执恢复第 2 项，零重复取消 POST，第 3 项未被自动发送
    await page.reload()
    await page.getByRole('button', { name: `查看${first.admission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    const recoverBtn = batch.getByRole('button', { name: '恢复原取消申请', exact: true })
    await expect(recoverBtn).toBeEnabled()
    await recoverBtn.click()

    const outcomes = batch.getByRole('region', { name: '取消申请逐项结果', exact: true })
    await expect(outcomes).toContainText('成功 2/3')
    await expect(recoverBtn).toHaveCount(0)
    expect(cancelPosts).toHaveLength(2)
    expect(receiptGets.some(url => url.includes(encodeURIComponent(cancelPosts[1]!.key)))).toBe(true)

    await page.unrouteAll({ behavior: 'wait' })
  } finally {
    await app.close()
  }
})
