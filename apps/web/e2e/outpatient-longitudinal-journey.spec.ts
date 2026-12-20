import { randomUUID } from 'node:crypto'
import { planListOutput, planReadOutput } from '@clinmesh/contracts/care-plan'
import { workItemListOutput, workItemMutationOutput, workItemOutreachListOutput, workItemReadOutput } from '@clinmesh/contracts/care-work-item'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { doctorCaseDetailSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { closureListResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { channelConsentSchema, patientFollowupWithdrawPlanResponseSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { subjectPackReadResponseSchema, subjectPackWriteResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { bindInProcessDelegatedSessionRequest } from '../../server/src/kernel/index.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { PATIENT_CHANNEL_PORT } from '../../server/src/modules/identity/ports.ts'
import { CARE_WORK_ITEM_PORT } from '../../server/src/modules/longitudinal-care/ports.ts'
import { signIn as signInRuntime } from '../../server/tests/fixtures/consultation.ts'
import { createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { practitionerRoleHeader } from '../../server/tests/fixtures/request-role.ts'
import { test, expect } from './fixtures.ts'
import {
  buildPatientH5Bundle,
  startOutpatientLongitudinalJourneyServer,
  step1PrevisitIntake,
  step2ConsultationSignAndInFlightComplete,
  step3AdvanceClockAndDispatchReport,
  step4ClosureReviewReleaseAndPatientConfirm,
  step5ReturnVisitAndCarePlanSign,
  step6AdvanceClockAndGenerateDueWorkItem,
  step7NurseDeliverEntryAndPatientReply,
  step8NurseInspectReplyVerifyFactsAndResolve,
} from './outpatient-longitudinal-journey.journey.ts'

test.describe.configure({ mode: 'default', timeout: 180_000 })

test('W4-27a 门诊纵向主旅程全链路（第 1–8 段）：诊前预问诊 → 在途完诊 → 跨日回报复核放行 → 照护计划签批 → 到期随访 → 护士交付与患者回复 → 运营台处置结案', async ({
  browser,
  webRoot,
}, testInfo) => {
  const patientRoot = await buildPatientH5Bundle(testInfo.outputPath('patient-journey'))
  const server = await startOutpatientLongitudinalJourneyServer(webRoot, patientRoot)
  const doctorContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const nurseContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const doctorErrors: string[] = []
  const nurseErrors: string[] = []
  try {
    const doctorPage = await doctorContext.newPage()
    doctorPage.on('pageerror', error => doctorErrors.push(error.message))
    const nursePage = await nurseContext.newPage()
    nursePage.on('pageerror', error => nurseErrors.push(error.message))
    server.resetModelCalls()

    // 第 1 段：诊前预问诊
    const step1 = await step1PrevisitIntake(browser, server)
    // 第 2 段：接诊签批开单（含在途完诊）
    const step2 = await step2ConsultationSignAndInFlightComplete(doctorPage, server, step1)
    // 第 3 段：Business Clock 跨日快进 + 检查执行出报告（含未放行前患者端不暴露数值核验）
    const step3 = await step3AdvanceClockAndDispatchReport(doctorPage, server, step1, step2)
    // 第 4 段：结果复核放行患者并确认
    const step4 = await step4ClosureReviewReleaseAndPatientConfirm(browser, doctorPage, server, step1, step2, step3)
    // 第 5 段：72 小时免收回诊与照护计划签批
    const step5 = await step5ReturnVisitAndCarePlanSign(doctorPage, server, step1)
    // 第 6 段：管理员经 /scenario-data 快进 Business Clock 跨过首个随访时点，幂等生成 pending-contact 工作项
    const step6 = await step6AdvanceClockAndGenerateDueWorkItem(browser, server, step1, step5)
    // 第 7 段：随访护士登录 /care-operations 认领、签发随访入口并登记交付 -> 患者移动端（360×740）完成核对、AI 同意与结构化随访回复
    const step7 = await step7NurseDeliverEntryAndPatientReply(browser, nursePage, server, step1, step5, step6)
    // 第 8 段：护士在 /care-operations 查看患者原始回复、验证待采信事实未采信前不进评分、本人处置结案且当日已处理量 +1
    const step8 = await step8NurseInspectReplyVerifyFactsAndResolve(nursePage, doctorPage, server, step1, step5, step7)

    expect(step4.closureId).toBe(step2.closureId)
    expect(step5.planId).toMatch(/\S/)
    expect(step6.workItemId).toBe(step7.workItemId)
    expect(step8.workItemId).toBe(step7.workItemId)
    expect(step8.reportedFactCount).toBeGreaterThan(0)
    expect(step8.resolvedAt).toMatch(/\S/)
    expect(doctorErrors).toEqual([])
    expect(nurseErrors).toEqual([])

    // 全程零模型调用断言（热路径与主旅程均不触发真实或合成模型调用）
    expect(server.getModelCalls()).toBe(0)
  } finally {
    await nurseContext.close()
    await doctorContext.close()
    await server.close()
  }
})

test('W4-27a 配套 HTTP 边界回归：热路径零模型调用、安静时段与面对面拦截、单计划退出与全渠道退订零外发、委托智能体禁止签批与认领', async ({
  webRoot,
}, testInfo) => {
  const patientRoot = await buildPatientH5Bundle(testInfo.outputPath('patient-http-boundary'))
  const server = await startOutpatientLongitudinalJourneyServer(webRoot, patientRoot)
  try {
    const { runtime, origin, password, followupNurse } = server
    server.resetModelCalls()

    const adminCookie = await signInRuntime(runtime, 'admin@demo.clinmesh.local', password, origin)
    const adminRole = practitionerRoleHeader(adminCookie)
    const adminHeaders = { cookie: adminCookie, ...adminRole }
    const nurseHeaders = {
      cookie: followupNurse.cookie,
      'x-clinmesh-practitioner-role': followupNurse.practitionerRoleId,
    }
    const postJson = (headers: Record<string, string>, path: string, body: unknown) =>
      runtime.app.request(path, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          origin,
        },
        body: JSON.stringify(body),
      })

    // 1) 通过真实挂号 -> 分诊 -> 首诊开始 HTTP 路径建立在诊病例，并签批两份生效照护计划（coronary-cad + t2dm-renal-care）
    const { patient, registration, caseId, triage } = await createTriagedCase(runtime, password)
    const doctorCookie = await signInRuntime(runtime, 'doctor@demo.clinmesh.local', password, origin)
    const doctorRole = practitionerRoleHeader(doctorCookie)
    const doctorHeaders = { cookie: doctorCookie, ...doctorRole }
    const doctorSession = await runtime.identity.resolveSessionContext(new Headers(doctorHeaders))

    const startFirstVisit = await postJson(
      doctorHeaders,
      `/api/his/v1/encounters/${encodeURIComponent(registration.encounterId)}/actions/start-first-visit`,
      {
        expectedVersions: {
          [`Encounter/${registration.encounterId}`]: '2',
          [`Task/${triage.doctorTaskId}`]: '1',
        },
        input: {},
      },
    )
    expect(startFirstVisit.status, await startFirstVisit.clone().text()).toBe(200)

    const source = { subjectKind: 'outpatient' as const, subjectId: caseId }
    const packSpecs = [
      { packId: 'coronary-cad', packVersion: '2026-12-11.r1', decisionId: 'followup.main', goals: ['LDL-C < 1.8 mmol/L'] },
      { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1', decisionId: 'followup.t2dm', goals: ['HbA1c < 7.0%'] },
    ]
    const actions = []
    for (const spec of packSpecs) {
      const confirmRes = await postJson(
        doctorHeaders,
        `/api/his/v1/patients/${encodeURIComponent(patient.id)}/disease-pack-bindings/confirm`,
        {
          input: {
            packId: spec.packId,
            responsibility: { kind: 'outpatient', id: caseId },
            expectedRevision: 0,
            reason: '门诊随访边界回归',
            evidence: [{ kind: 'clinician-assessment', note: '合成边界回归评估' }],
          },
        },
      )
      expect(confirmRes.status, await confirmRes.clone().text()).toBe(200)
      const subjectBindingsRes = await runtime.app.request(
        `/api/his/v1/patients/${encodeURIComponent(patient.id)}/disease-pack-bindings/subjects/outpatient/${encodeURIComponent(caseId)}`,
        { headers: doctorHeaders },
      )
      expect(subjectBindingsRes.status, await subjectBindingsRes.clone().text()).toBe(200)
      const existingSubjectBinding = subjectPackReadResponseSchema
        .parse(await subjectBindingsRes.json())
        .items.find(item => item.packId === spec.packId)
      let bindingRevision = existingSubjectBinding?.revision ?? 0
      if (existingSubjectBinding?.status !== 'adopted') {
        const adoptRes = await postJson(
          doctorHeaders,
          `/api/his/v1/patients/${encodeURIComponent(patient.id)}/disease-pack-bindings/adopt`,
          {
            input: {
              ...source,
              packId: spec.packId,
              packVersion: spec.packVersion,
              expectedRevision: bindingRevision,
              reason: '门诊随访边界回归',
            },
          },
        )
        expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
        bindingRevision = subjectPackWriteResponseSchema.parse(await adoptRes.json()).data.binding.revision
      }
      const protocol = runtime.moduleHost.ports
        .resolve(DISEASE_PACK_DECLARATION_READ_PORT)
        .getDeclaration(spec.packId, spec.packVersion)!.followUpProtocols[0]!
      actions.push({
        packId: spec.packId,
        packVersion: spec.packVersion,
        kind: 'activate' as const,
        bindingRevision,
        decisionId: spec.decisionId,
        protocol,
        goals: spec.goals,
        reason: '门诊随访边界回归',
        nurseRoleId: followupNurse.practitionerRoleId,
        unitPool: true,
      })
    }

    const editRes = await postJson(doctorHeaders, '/api/his/v1/clinical-changesets/actions/edit', {
      input: {
        ...source,
        expectedRev: 0,
        edits: [{
          groupKind: 'longitudinal-action',
          operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: { patientId: patient.id, actions } }],
        }],
      },
    })
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const changeset = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const longitudinalGroupId = changeset.groups.find(group => group.groupKind === 'longitudinal-action')!.groupId
    const previewRes = await postJson(doctorHeaders, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { ...source, expectedRev: changeset.rev, selectedGroupIds: [longitudinalGroupId] },
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    const signRes = await postJson(doctorHeaders, '/api/his/v1/clinical-changesets/actions/sign', {
      input: {
        ...source,
        expectedRev: changeset.rev,
        selectedGroupIds: [longitudinalGroupId],
        previewDigest: preview.payloadDigest,
        expectedVersions: preview.expectedVersions,
      },
    })
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    const signedPlanIds = signClinicalChangesetResponseSchema
      .parse(await signRes.json())
      .effects.filter(effect => effect.reference.startsWith('CarePlan/'))
      .map(effect => effect.reference.split('/')[1]!)
    expect(signedPlanIds).toHaveLength(2)
    const [cadPlanId, t2dmPlanId] = signedPlanIds as [string, string]

    // 通过 scenario.advance-time 快进时钟跨过 T+30（落在 10:00 Asia/Shanghai），生成 t-plus-7 / t-plus-14 / t-plus-30（面对面）工作项
    const advanceClock = async (targetVirtualTime: string) => {
      const stateRes = await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: adminHeaders })
      expect(stateRes.status, await stateRes.clone().text()).toBe(200)
      const state = scenarioStateSchema.parse(await stateRes.json())
      const advanceRes = await postJson(
        adminHeaders,
        `/api/sim/v1/scenario-runs/${encodeURIComponent(state.scenarioRunId)}/actions/advance-time`,
        { input: { expectedVirtualTime: state.virtualTime, targetVirtualTime } },
      )
      expect(advanceRes.status, await advanceRes.clone().text()).toBe(200)
      const clockScope = {
        workspaceId: doctorSession.actor.workspaceId,
        epoch: doctorSession.actor.epoch,
        scenarioRunId: state.scenarioRunId,
      }
      await runtime.workflow.businessClock.waitForDueWork(clockScope)
      return clockScope
    }

    const formatShanghaiDay = (ms: number) =>
      new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(ms))

    const initialScenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: adminHeaders })).json(),
    )
    const t31Day = formatShanghaiDay(Date.parse(initialScenario.virtualTime) + 31 * 86_400_000)
    const clockScope = await advanceClock(`${t31Day}T10:00:00+08:00`)

    // 2) 打开患者与工作项热路径读取：医生与随访护士热路径模型调用次数均为 0
    const doctorCaseRes = await runtime.app.request(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}`, {
      headers: doctorHeaders,
    })
    expect(doctorCaseRes.status, await doctorCaseRes.clone().text()).toBe(200)
    doctorCaseDetailSchema.parse(await doctorCaseRes.json())

    const ledgerRes = await runtime.app.request(
      `/api/his/v1/outpatient/cases/${encodeURIComponent(caseId)}/clinical-fact-ledger`,
      { headers: doctorHeaders },
    )
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    clinicalFactLedgerSchema.parse(await ledgerRes.json())

    const myItems = await runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: doctorHeaders })
    expect(myItems.status, await myItems.clone().text()).toBe(200)

    const closures = await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: doctorHeaders })
    expect(closures.status, await closures.clone().text()).toBe(200)
    closureListResponseSchema.parse(await closures.json())

    const plans = await runtime.app.request(
      `/api/his/v1/longitudinal/care-plans?patientId=${encodeURIComponent(patient.id)}`,
      { headers: doctorHeaders },
    )
    expect(plans.status, await plans.clone().text()).toBe(200)
    expect(planListOutput.parse(await plans.json()).plans).toHaveLength(2)

    const nurseWorkItemsRes = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${encodeURIComponent(patient.id)}`,
      { headers: nurseHeaders },
    )
    expect(nurseWorkItemsRes.status, await nurseWorkItemsRes.clone().text()).toBe(200)
    const workItems = workItemListOutput.parse(await nurseWorkItemsRes.json()).workItems
    const cadT7 = workItems.find(item => item.carePlanId === cadPlanId && item.timepointId === 't-plus-7')!
    const cadT30 = workItems.find(item => item.carePlanId === cadPlanId && item.timepointId === 't-plus-30')!
    const t2dmT7 = workItems.find(item => item.carePlanId === t2dmPlanId && item.timepointId === 't-plus-7')!
    expect(cadT7).toBeDefined()
    expect(cadT30).toMatchObject({ kind: 'in-person-followup' })
    expect(t2dmT7).toBeDefined()

    const workItemReadRes = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(cadT7.workItemId)}`,
      { headers: nurseHeaders },
    )
    expect(workItemReadRes.status, await workItemReadRes.clone().text()).toBe(200)
    workItemReadOutput.parse(await workItemReadRes.json())

    const outreachReadRes = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(cadT7.workItemId)}/outreach-attempts`,
      { headers: nurseHeaders },
    )
    expect(outreachReadRes.status, await outreachReadRes.clone().text()).toBe(200)
    workItemOutreachListOutput.parse(await outreachReadRes.json())
    expect(server.getModelCalls()).toBe(0)

    // 3) 面对面随访工作项（t-plus-30）禁止自动完成 -> 422 WORK_ITEM_IN_PERSON_REQUIRED
    const t30ClaimRes = await postJson(
      nurseHeaders,
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(cadT30.workItemId)}/claim`,
      { input: { expectedRevision: cadT30.revision } },
    )
    expect(t30ClaimRes.status, await t30ClaimRes.clone().text()).toBe(200)
    const t30Claimed = workItemMutationOutput.parse(await t30ClaimRes.json()).data.workItem

    const autoCompleteRejected = await postJson(
      nurseHeaders,
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(cadT30.workItemId)}/resolve`,
      { input: { expectedRevision: t30Claimed.revision, mode: 'auto-complete' } },
    )
    expect(autoCompleteRejected.status, await autoCompleteRejected.clone().text()).toBe(422)
    expect(await autoCompleteRejected.json()).toMatchObject({ error: { code: 'WORK_ITEM_IN_PERSON_REQUIRED' } })

    // 4) 签发随访入口 -> 患者兑换并同意 -> 安静时段拦截（22:00 阻断 409 WORK_ITEM_QUIET_HOURS，白天 08:00–20:30 放行）
    const issued = await postJson(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: cadT7.workItemId },
    })
    expect(issued.status, await issued.clone().text()).toBe(200)
    const entry = issueEntryResponseSchema.parse(await issued.json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ entryToken: entry.entryToken, birthDate: '1990-05-10' }),
    })
    expect(exchanged.status, await exchanged.clone().text()).toBe(200)
    const patientCookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
    const patientPageId = exchanged.headers.get('x-patient-page')!
    const patientSecret = patientCookie.slice(patientCookie.indexOf('=') + 1)

    const consentRes = await runtime.app.request('/api/patient-channel/followup/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientCookie, 'x-patient-page': patientPageId, origin },
      body: JSON.stringify({ agree: true, idempotencyKey: randomUUID() }),
    })
    expect(consentRes.status, await consentRes.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await consentRes.json())).toEqual({ status: 'consented' })

    const workItemPort = runtime.moduleHost.ports.resolve(CARE_WORK_ITEM_PORT)
    const channelPort = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
    const patientSession = channelPort.authenticate(patientSecret)

    // 10:00（允许窗口 08:00–20:30 内）：通过安全判定（未接外部通知端口时降级为 manual-pending-contact）
    expect(workItemPort.assertAutomaticOutreachEligible(clockScope, cadT7.workItemId)).toMatchObject({
      mode: 'manual-pending-contact',
      canAutoDispatch: false,
    })

    // 快进至夜间 22:00（安静时段）：阻断自动外发 409 WORK_ITEM_QUIET_HOURS
    await advanceClock(`${t31Day}T22:00:00+08:00`)
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockScope, cadT7.workItemId)).toThrowError(
      expect.objectContaining({ code: 'WORK_ITEM_QUIET_HOURS', status: 409 }),
    )

    // 快进至次日 09:00（回到非安静时段）：恢复通过
    const t32Day = formatShanghaiDay(Date.parse(`${t31Day}T10:00:00+08:00`) + 86_400_000)
    await advanceClock(`${t32Day}T09:00:00+08:00`)
    expect(workItemPort.assertAutomaticOutreachEligible(clockScope, cadT7.workItemId)).toMatchObject({
      mode: 'manual-pending-contact',
      canAutoDispatch: false,
    })

    // 5) 单计划退出与全渠道退订后零自动外发
    // 5a. 仅退出冠心病随访计划：冠心病计划撤销且其工作项零自动外发，但糖尿病计划仍生效且不受影响
    const withdrawRes = await runtime.app.request('/api/patient-channel/followup/withdraw-plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientCookie, 'x-patient-page': patientPageId, origin },
      body: JSON.stringify({ confirmed: true, idempotencyKey: randomUUID(), reason: '仅退出冠心病随访' }),
    })
    expect(withdrawRes.status, await withdrawRes.clone().text()).toBe(200)
    const withdrawn = patientFollowupWithdrawPlanResponseSchema.parse(await withdrawRes.json())
    expect(withdrawn.planId).toBe(cadPlanId)
    expect(withdrawn.planStatus).toBe('revoked')
    expect(withdrawn.cancelledWorkItemIds).toContain(cadT7.workItemId)

    const cadPlanAfterWithdraw = planReadOutput.parse(
      await (await runtime.app.request(`/api/his/v1/longitudinal/care-plans/${encodeURIComponent(cadPlanId)}`, {
        headers: doctorHeaders,
      })).json(),
    ).plan
    expect(cadPlanAfterWithdraw.status).toBe('revoked')
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockScope, cadT7.workItemId)).toThrowError(
      expect.objectContaining({ code: 'WORKFLOW_CONFLICT', status: 409 }),
    )
    // 另一计划（糖尿病）仍生效且允许窗口内可通过判定
    expect(workItemPort.assertAutomaticOutreachEligible(clockScope, t2dmT7.workItemId)).toMatchObject({
      mode: 'manual-pending-contact',
      canAutoDispatch: false,
    })

    // 5b. 全渠道退订：剩余生效计划亦被阻断，全院零自动外发
    const optOutResponse = await runtime.app.request('/api/patient-channel/consent/opt-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientCookie, origin },
      body: JSON.stringify({}),
    })
    expect(optOutResponse.status, await optOutResponse.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await optOutResponse.json())).toEqual({ status: 'opted-out' })
    expect(() => channelPort.assertAutomaticOutbound(patientSession)).toThrowError(
      expect.objectContaining({ code: 'PATIENT_CHANNEL_OPTED_OUT', status: 409 }),
    )
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockScope, t2dmT7.workItemId)).toThrowError(
      expect.objectContaining({ code: 'PATIENT_CHANNEL_OPTED_OUT', status: 409 }),
    )

    // 6) 委托智能体禁止直接签批临床变更集与认领随访工作项（底线 1：智能体只能提案）
    const delegatedBinding = await runtime.identity.resolveDelegatedSessionBinding!(new Headers(doctorHeaders))
    const delegatedContext = {
      ...doctorSession.actor,
      roleCode: 'outpatient-doctor' as const,
      actorId: 'actor-clinician-assistant',
      delegatingActorId: doctorSession.actor.actorId,
      delegatedSessionId: delegatedBinding.authSessionId,
      practitionerId: doctorSession.actor.practitionerId!,
      practitionerRoleId: doctorSession.actor.practitionerRoleId!,
      organizationId: doctorSession.actor.organizationId!,
      locationId: doctorSession.actor.locationId!,
    }

    const signRequest = new Request(`${origin}/api/his/v1/clinical-changesets/actions/sign`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'patient',
          subjectId: patient.id,
          expectedRev: 1,
          selectedGroupIds: ['group-nonexistent'],
          previewDigest: 'synthetic-digest',
          expectedVersions: {},
        },
      }),
    })
    bindInProcessDelegatedSessionRequest(signRequest.headers, delegatedContext)
    expect((await runtime.app.fetch(signRequest)).status).toBe(403)

    const delegatedClaimRequest = new Request(
      `${origin}/api/his/v1/longitudinal/work-items/${encodeURIComponent(t2dmT7.workItemId)}/claim`,
      {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ input: { expectedRevision: t2dmT7.revision } }),
      },
    )
    bindInProcessDelegatedSessionRequest(delegatedClaimRequest.headers, delegatedContext)
    expect((await runtime.app.fetch(delegatedClaimRequest)).status).toBe(403)

    expect(server.getModelCalls()).toBe(0)
  } finally {
    await server.close()
  }
})
