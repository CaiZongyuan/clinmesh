import { randomUUID } from 'node:crypto'
import { planListOutput } from '@clinmesh/contracts/care-plan'
import { closureListResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { channelConsentSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { bindInProcessDelegatedSessionRequest } from '../../server/src/kernel/index.ts'
import { PATIENT_CHANNEL_PORT } from '../../server/src/modules/identity/ports.ts'
import { signIn as signInRuntime } from '../../server/tests/fixtures/consultation.ts'
import { createRegisteredCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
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
} from './outpatient-longitudinal-journey.journey.ts'

test.describe.configure({ mode: 'default', timeout: 180_000 })

test('W4-27a 门诊纵向主旅程第一阶段（第 1–5 段）：诊前预问诊 → 在途完诊 → 跨日回报复核放行 → 72h 回诊与照护计划签批', async ({
  browser,
  webRoot,
}, testInfo) => {
  const patientRoot = await buildPatientH5Bundle(testInfo.outputPath('patient-journey'))
  const server = await startOutpatientLongitudinalJourneyServer(webRoot, patientRoot)
  const doctorContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const doctorErrors: string[] = []
  try {
    const doctorPage = await doctorContext.newPage()
    doctorPage.on('pageerror', error => doctorErrors.push(error.message))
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

    expect(step4.closureId).toBe(step2.closureId)
    expect(step5.planId).toMatch(/\S/)
    expect(doctorErrors).toEqual([])

    // 全程零模型调用断言（热路径与主旅程均不触发真实或合成模型调用）
    expect(server.getModelCalls()).toBe(0)
  } finally {
    await doctorContext.close()
    await server.close()
  }
})

test('W4-27a 配套 HTTP 边界回归：热路径零模型调用、全渠道退订拦截自动外发、委托智能体禁止签批', async ({
  webRoot,
}, testInfo) => {
  const patientRoot = await buildPatientH5Bundle(testInfo.outputPath('patient-http-boundary'))
  const server = await startOutpatientLongitudinalJourneyServer(webRoot, patientRoot)
  try {
    const { runtime, origin, password } = server
    server.resetModelCalls()

    // 1) 挂号并签发诊前入口 -> 兑换患者会话 -> 授予通道外发同意 -> 患者全渠道退订 -> 自动外发检查被拦截
    const { patient, registration, registrarCookie } = await createRegisteredCase(runtime, password)
    const registrarRole = practitionerRoleHeader(registrarCookie)
    const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...registrarRole,
      },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }),
    })
    expect(issued.status, await issued.clone().text()).toBe(200)
    const entry = issueEntryResponseSchema.parse(await issued.json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ entryToken: entry.entryToken }),
    })
    expect(exchanged.status, await exchanged.clone().text()).toBe(200)
    const patientCookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
    const patientSecret = patientCookie.slice(patientCookie.indexOf('=') + 1)

    const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
    const patientSession = channel.authenticate(patientSecret)
    channel.changeConsent(patientSession, { status: 'consented', basis: 'journey-e2e-consent', expectedVersion: 0 })
    expect(() => channel.assertAutomaticOutbound(patientSession)).not.toThrow()

    const optOutResponse = await runtime.app.request('/api/patient-channel/consent/opt-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientCookie, origin },
      body: JSON.stringify({}),
    })
    expect(optOutResponse.status, await optOutResponse.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await optOutResponse.json())).toEqual({ status: 'opted-out' })
    expect(() => channel.assertAutomaticOutbound(patientSession)).toThrowError(
      expect.objectContaining({ code: 'PATIENT_CHANNEL_OPTED_OUT', status: 409 }),
    )

    // 2) 热路径读取医生本人事项、闭环列表、照护计划列表：全部 0 次模型调用
    const doctorCookie = await signInRuntime(runtime, 'doctor@demo.clinmesh.local', password, origin)
    const doctorRole = practitionerRoleHeader(doctorCookie)
    const doctorHeaders = { cookie: doctorCookie, ...doctorRole }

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
    planListOutput.parse(await plans.json())

    // 3) 委托智能体禁止直接签批临床变更集与照护计划（底线 1：智能体只能提案）
    const doctorSession = await runtime.identity.resolveSessionContext(new Headers(doctorHeaders))
    const delegatedBinding = await runtime.identity.resolveDelegatedSessionBinding!(new Headers(doctorHeaders))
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
    bindInProcessDelegatedSessionRequest(signRequest.headers, {
      ...doctorSession.actor,
      roleCode: 'outpatient-doctor',
      actorId: 'actor-clinician-assistant',
      delegatingActorId: doctorSession.actor.actorId,
      delegatedSessionId: delegatedBinding.authSessionId,
      practitionerId: doctorSession.actor.practitionerId!,
      practitionerRoleId: doctorSession.actor.practitionerRoleId!,
      organizationId: doctorSession.actor.organizationId!,
      locationId: doctorSession.actor.locationId!,
    })
    const delegatedSign = await runtime.app.fetch(signRequest)
    expect(delegatedSign.status).toBe(403)

    expect(server.getModelCalls()).toBe(0)
  } finally {
    await server.close()
  }
})
