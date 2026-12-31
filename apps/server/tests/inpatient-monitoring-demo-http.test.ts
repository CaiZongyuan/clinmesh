import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { inpatientMonitoringDemoPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  inpatientMonitoringBundleSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { afterEach, describe, expect, it } from 'vitest'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const tempDirs: string[] = []

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close()
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { force: true, recursive: true })
  }
})

async function createRuntime(options?: { readonly now?: () => Date }) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-inpatient-mon-demo-'))
  tempDirs.push(dir)
  const password = `Test-${randomUUID()}-Aa1!`
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: password,
    demoProfile: 'full-hospital',
    migrationMode: 'apply',
    ...(options?.now === undefined ? {} : { now: options.now }),
    skipStartupExamVerification: true,
    trustedOrigins: [ORIGIN],
  })
  runtimes.push(runtime)
  return { password, runtime }
}

async function signIn(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  email: string,
  password: string,
): Promise<string> {
  const res = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const setCookie = res.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

describe('Issue #1162: full-hospital 管理员一键准备 3 床梯度住院监护演示病例', () => {
  it('在空白病区经真实业务命令准备 3 床梯度监护演示病例（含 2床 7 天演变轨迹）、支持幂等重放、拒绝非空白病区与越权调用', async () => {
    const { password, runtime } = await createRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)

    const sessionRes = await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })
    expect(sessionRes.status).toBe(200)
    const session = (await sessionRes.json()) as { actor: { epoch: string } }
    const epoch = session.actor.epoch

    // 1. 非管理员（住院医生）无权调用
    const forbiddenRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: epoch } }),
    })
    expect(forbiddenRes.status).toBe(403)

    // 2. 过期世代返回 409 INPATIENT_MONITORING_DEMO_EPOCH_CONFLICT
    const staleEpochRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-stale' } }),
    })
    expect(staleEpochRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleEpochRes.json()).error.code).toBe('INPATIENT_MONITORING_DEMO_EPOCH_CONFLICT')

    // 3. 管理员一键准备 3 床梯度住院监护演示病例（零外部模型调用）
    const prepareKey = randomUUID()
    const prepareRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': prepareKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: epoch } }),
    })
    expect(prepareRes.status, await prepareRes.clone().text()).toBe(200)
    const prepared = inpatientMonitoringDemoPrepareResponseSchema.parse(await prepareRes.json())
    expect(prepared.data.wardId).toBe('ward-general')
    expect(prepared.data.beds).toHaveLength(3)

    const bed1 = prepared.data.beds.find(b => b.bedId === 'bed-general-1')!
    const bed2 = prepared.data.beds.find(b => b.bedId === 'bed-general-2')!
    const bed3 = prepared.data.beds.find(b => b.bedId === 'bed-general-3')!
    expect(bed1.patientName).toBe('周秀兰')
    expect(bed2.patientName).toBe('赵德明')
    expect(bed2.riskTier).toBe('high')
    expect(bed3.patientName).toBe('林建国')
    expect(bed3.riskTier).toBe('low')

    // 4. 住院医生读取病区全景看板：3 床全部在院且包含高危、关注与平稳梯度
    const wardRes = await runtime.app.request('/api/his/v1/inpatient/ward-monitoring?wardId=ward-general', {
      headers: { cookie: doctorCookie },
    })
    expect(wardRes.status, await wardRes.clone().text()).toBe(200)
    const wardOverview = inpatientWardMonitoringOverviewSchema.parse(await wardRes.json())
    expect(wardOverview.summary.totalBeds).toBe(3)
    expect(wardOverview.summary.occupiedBeds).toBe(3)
    expect(wardOverview.summary.emptyBeds).toBe(0)
    expect(wardOverview.summary.highRiskCount).toBe(1)
    expect(wardOverview.summary.escalationCount).toBeGreaterThanOrEqual(2)
    expect(wardOverview.beds.find(b => b.admissionId === bed1.admissionId)?.hasStandbyPciDecision).toBe(true)

    // 5. 2床 赵德明具备 7 天连续演变轨迹（12 次体征、7 个住院日出入量由负/平转 +1570 mL 伴少尿 380 mL、MEWS 4）
    const zhaoMonRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${bed2.admissionId}/monitoring`, {
      headers: { cookie: doctorCookie },
    })
    expect(zhaoMonRes.status, await zhaoMonRes.clone().text()).toBe(200)
    const zhaoMon = inpatientMonitoringBundleSchema.parse(await zhaoMonRes.json())
    expect(zhaoMon.vitalSignsHistory).toHaveLength(12)
    expect(zhaoMon.dailyFluidBalances).toHaveLength(7)
    expect(zhaoMon.glucoseReadings).toHaveLength(9)
    expect(zhaoMon.dailyCareEntries).toHaveLength(3)
    expect(zhaoMon.summary.latestMews?.total).toBe(4)
    expect(zhaoMon.summary.todayFluidBalance).toMatchObject({
      balanceAlert: 'positive-overload',
      netBalanceMl: 1570,
      oliguriaAlert: true,
      urineMl: 380,
    })
    expect(zhaoMon.summary.rolling24hFluidBalance).toMatchObject({
      balanceAlert: 'positive-overload',
      netBalanceMl: 2170,
      totalIntakeMl: 3500,
      totalOutputMl: 1330,
      urineMl: 1330,
    })
    expect(zhaoMon.summary.rolling24hFluidBalance?.byShift.day.entryCount).toBeGreaterThan(0)
    expect(zhaoMon.summary.rolling24hFluidBalance?.byShift.evening.entryCount).toBeGreaterThan(0)
    expect(zhaoMon.summary.rolling24hFluidBalance?.byShift.night.entryCount).toBeGreaterThan(0)

    // 6. 1床 周秀兰包含穿刺点护理交班与窦缓 HR 51
    const zhouMonRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${bed1.admissionId}/monitoring`, {
      headers: { cookie: doctorCookie },
    })
    expect(zhouMonRes.status).toBe(200)
    const zhouMon = inpatientMonitoringBundleSchema.parse(await zhouMonRes.json())
    expect(zhouMon.summary.latestVital?.pulseBpm).toBe(51)
    expect(zhouMon.summary.currentPunctureSite?.siteLabel).toBe('右桡动脉穿刺处')
    expect(zhouMon.summary.unacknowledgedEscalationCount).toBe(1)

    // 7. 同一 idempotency-key 重放返回一致回执，不产生重复住院记录
    const replayRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': prepareKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: epoch } }),
    })
    expect(replayRes.status, await replayRes.clone().text()).toBe(200)
    const replayed = inpatientMonitoringDemoPrepareResponseSchema.parse(await replayRes.json())
    expect(replayed.data).toEqual(prepared.data)

    // 8. 非空白病区使用新的 idempotency-key 被空白病区守卫拒绝（409）
    const conflictRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: epoch } }),
    })
    expect(conflictRes.status).toBe(409)
    expect(apiErrorSchema.parse(await conflictRes.json()).error.code).toBe('INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY')

    // 9. 常规「重置数据（保留患者库）」重放 3 例 registered 登记至新世代后，可再次一键准备 3 床演示病例
    const curRun = (await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })).json()) as { scenarioRunId: string }
    const resetRes = await runtime.app.request(`/api/sim/v1/scenario-runs/${curRun.scenarioRunId}/actions/reset`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ clearPatientLibrary: false }),
    })
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)
    const nextSession = (await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json()) as { actor: { epoch: string } }
    expect(nextSession.actor.epoch).not.toBe(epoch)

    const secondPrepareRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: nextSession.actor.epoch } }),
    })
    expect(secondPrepareRes.status, await secondPrepareRes.clone().text()).toBe(200)
    const secondPrepared = inpatientMonitoringDemoPrepareResponseSchema.parse(await secondPrepareRes.json())
    expect(secondPrepared.data.beds).toHaveLength(3)
  }, 60_000)

  it('在晚间（19:41 +08:00）且系统墙钟实时推进的环境下准备 3 床演示病例不会触发计划手术时间冲突，且终点锚定北京时间 12:00', async () => {
    // 模拟真实运行服务：起始于北京时间 19:41:12.456，每次读取墙钟推进 +250ms
    let wallMs = Date.parse('2026-12-30T19:41:12.456+08:00')
    const { password, runtime } = await createRuntime({
      now: () => {
        wallMs += 250
        return new Date(wallMs)
      },
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)

    const session = (await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json()) as { actor: { epoch: string } }

    const prepareRes = await runtime.app.request('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { expectedEpoch: session.actor.epoch } }),
    })
    expect(prepareRes.status, await prepareRes.clone().text()).toBe(200)
    const prepared = inpatientMonitoringDemoPrepareResponseSchema.parse(await prepareRes.json())
    expect(prepared.data.beds).toHaveLength(3)

    // 验证终点锚定在北京时间 12:xx（不会落到凌晨导致今日出入量跨自然日拆分）
    const shanghaiHour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' })
        .format(new Date(prepared.data.virtualTime)),
    )
    expect(shanghaiHour).toBe(12)

    const zhaoBed = prepared.data.beds.find(bed => bed.patientName === '赵德明')!
    const zhaoMonRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhaoBed.admissionId}/monitoring`, {
      headers: { cookie: doctorCookie },
    })
    expect(zhaoMonRes.status).toBe(200)
    const zhaoMon = inpatientMonitoringBundleSchema.parse(await zhaoMonRes.json())
    expect(zhaoMon.summary.todayFluidBalance).toMatchObject({
      balanceAlert: 'positive-overload',
      netBalanceMl: 1570,
      oliguriaAlert: true,
      urineMl: 380,
    })
  }, 60_000)
})
